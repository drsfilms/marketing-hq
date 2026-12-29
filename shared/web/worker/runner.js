// Starts, feeds and stops the app's one container. Runs inside a Durable Object (see index.js).
//
// The container stops when nobody has used it for `sleepMinutes`. Work that outlives a request must not be cut off,
// so an alarm asks the app every minute whether it is busy (`busy` in app.json, a path that answers {"busy": bool})
// and keeps it up until it is not. If the container dies while busy, the alarm starts it again and the app picks up
// its own queue. Scheduled commands run inside the same container and are followed by the same alarm.
import { FILES_HOST, KEYED_HOSTS, SANDBOX_HOST, containerEnv, missing } from "./lib.js";

const MINUTE = 60_000;
const BOOT_SECONDS = 90;
const GIVE_UP_AFTER = 5;
const text = (buffer) => new TextDecoder().decode(buffer);

// Runs $3 for at most $2 seconds, leaves its output and exit code where a later alarm finds them.
const RUN = 'f=/tmp/job-$1; rm -f "$f.exit"; timeout -k 30 "$2" sh -c "$3" >"$f.log" 2>&1; echo $? >"$f.exit"';
const READ = 'f=/tmp/job-$1; cat "$f.exit" 2>/dev/null && tail -c 3000 "$f.log"; true';

export class Runner {
  constructor(ctx, env, app, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
    Object.assign(this, { ctx, app, sleep, container: ctx.container, storage: ctx.storage, env: containerEnv(env, app) });
    this.idleMs = (app.sleepMinutes || 10) * MINUTE;
    // The timeout does not survive a restart of this object.
    if (this.container.running) ctx.blockConcurrencyWhile(() => this.container.setInactivityTimeout(this.idleMs));
  }

  // --- requests ---

  async fetch(request) {
    try {
      await this.ready();
    } catch (e) {
      console.error(`${this.app.slug}: ${e.message}`);
      return new Response(e.setup ? e.message : "The app did not start. Its logs say why.", { status: 503, headers: { "retry-after": "30" } });
    }
    if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now() + MINUTE);
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set("x-forwarded-host", url.host);
    headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
    for (const name of ["host", "expect"]) headers.delete(name); // curl asks "expect: 100-continue" for large uploads
    try {
      return await this.port(url.pathname + url.search, new Request(request, { headers, redirect: "manual" }));
    } catch (e) {
      this.healthy = false; // the next request checks, and starts it again if it is gone
      console.error(`${this.app.slug}: ${request.method} ${url.pathname} was cut off: ${e.message}`);
      return new Response("The app stopped answering. Try again.", { status: 502 });
    }
  }

  port(path, init) {
    return this.container.getTcpPort(this.app.port).fetch(`http://container${path}`, init);
  }

  // --- container ---

  ready() {
    return (this.booting ??= this.boot().finally(() => { this.booting = undefined; }));
  }

  async boot() {
    const want = await this.version();
    if (this.container.running) {
      const current = (await this.storage.get("version")) === want;
      if (current && this.healthy) return;
      // A new image or a changed setting: swap as soon as nothing is under way.
      if (!current && !(await this.working().catch(() => false))) await this.stop();
    }
    if (!this.container.running) await this.start(want);
    await this.waitUntilHealthy();
    this.healthy = true;
  }

  async version() {
    const what = JSON.stringify([this.container.images.app, this.env, this.app]);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(what));
    return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  async start(version) {
    const unset = missing(this.env, this.app);
    if (unset.length) throw Object.assign(new Error(`Not set up yet. Set the Worker secret ${unset.join(", ")}.`), { setup: true });
    this.healthy = false;
    for (const host of KEYED_HOSTS) await this.container.interceptOutboundHttps(host, this.ctx.exports.Outbound);
    if (this.app.files) await this.container.interceptOutboundHttp(FILES_HOST, this.ctx.exports.Files);
    if (this.app.sandbox) await this.container.interceptOutboundHttp(SANDBOX_HOST, this.ctx.exports.Sandboxes);
    await this.storage.put({ version, boot: crypto.randomUUID() });
    this.container.start({
      image: this.container.images.app,
      instance: this.app.size || "basic",
      enableInternet: true, // Postgres
      env: this.env,
      ...(this.app.start && { entrypoint: ["sh", "-c", this.app.start] }),
    });
    await this.container.setInactivityTimeout(this.idleMs);
  }

  async waitUntilHealthy() {
    for (const end = Date.now() + BOOT_SECONDS * 1000; Date.now() < end; await this.sleep(250)) {
      if (!this.container.running) throw new Error("the container stopped while starting");
      try {
        const r = await this.port(this.app.health, { signal: AbortSignal.timeout(2000) });
        await r.body?.cancel();
        if (r.ok) return;
      } catch { /* not listening yet */ }
    }
    await this.container.destroy();
    throw new Error(`${this.app.health} did not answer within ${BOOT_SECONDS} s`);
  }

  async stop() {
    this.healthy = false;
    this.container.signal(15);
    await Promise.race([this.container.monitor().catch(() => {}), this.sleep(30_000)]);
    if (this.container.running) await this.container.destroy();
  }

  // --- background work ---

  /** Is the container that runs now doing something that a restart would cut off? */
  async working() {
    const boot = await this.storage.get("boot");
    for (const job of (await this.storage.list({ prefix: "job:" })).values()) if (job.boot === boot) return true;
    if (!this.app.busy) return false;
    const r = await this.port(this.app.busy, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`${this.app.busy} answered ${r.status}`);
    return (await r.json()).busy === true;
  }

  /** Called by the cron trigger. The alarm does the work, so nothing is lost if this object restarts. */
  async schedule(names) {
    for (const name of names) {
      if (await this.storage.get(`job:${name}`)) console.warn(`${this.app.slug}: job ${name} is still running, skipped`);
      else await this.storage.put(`job:${name}`, { attempt: 1 });
    }
    await this.storage.setAlarm(Date.now());
  }

  async alarm() {
    const queued = (await this.storage.list({ prefix: "job:" })).size > 0;
    if (!queued && !this.container.running && !(await this.storage.get("busy"))) return;
    let again;
    try {
      await this.ready();
      await this.followJobs();
      const busy = (await this.storage.list({ prefix: "job:" })).size > 0 || (await this.working());
      await this.storage.put({ busy, failures: 0 });
      again = busy && MINUTE;
    } catch (e) {
      const failures = ((await this.storage.get("failures")) || 0) + 1;
      console.error(`${this.app.slug}: background check failed (${failures}): ${e.message}`);
      this.healthy = false;
      if (failures >= GIVE_UP_AFTER) {
        // Do not restart a broken app for ever. The next visit or the next scheduled job tries again.
        const jobs = [...(await this.storage.list({ prefix: "job:" })).keys()];
        for (const key of jobs) await this.storage.delete(key);
        await this.storage.put({ busy: false, failures: 0 });
        console.error(`${this.app.slug}: gave up${jobs.length ? `, dropped ${jobs.join(", ")}` : ""}`);
      } else {
        await this.storage.put("failures", failures);
        again = MINUTE * 2 ** (failures - 1);
      }
    }
    if (again) await this.storage.setAlarm(Date.now() + again);
  }

  async followJobs() {
    const boot = await this.storage.get("boot");
    for (const [key, state] of await this.storage.list({ prefix: "job:" })) {
      const name = key.slice(4);
      const job = this.app.jobs?.find((j) => j.name === name);
      if (!job) { await this.storage.delete(key); continue; } // removed from app.json
      let attempt = state.attempt;
      if (state.boot) {
        const { exit, log } = state.boot === boot ? await this.readJob(name) : { exit: "lost", log: "the container stopped" };
        if (exit === "" && Date.now() < state.started + (job.timeoutSeconds + 120) * 1000) continue; // still running
        if (exit === "0") {
          console.log(`${this.app.slug}: job ${name} finished\n${log}`);
          await this.storage.delete(key);
          continue;
        }
        console.error(`${this.app.slug}: job ${name} failed (${exit || "no exit code"}, attempt ${attempt})\n${log}`);
        if (attempt > (job.retries ?? 1)) { await this.storage.delete(key); continue; }
        attempt++;
      }
      await this.container.exec(["sh", "-c", RUN, "job", name, String(job.timeoutSeconds), job.command], { env: this.env });
      await this.storage.put(key, { attempt, boot, started: Date.now() });
    }
  }

  async readJob(name) {
    const p = await this.container.exec(["sh", "-c", READ, "job", name]);
    const out = text((await p.output()).stdout);
    const end = out.indexOf("\n");
    return end < 0 ? { exit: "", log: "" } : { exit: out.slice(0, end), log: out.slice(end + 1) };
  }
}
