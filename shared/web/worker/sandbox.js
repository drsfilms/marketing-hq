// A sandbox: a second, short-lived container for work that must not run inside the app, such as a coding agent or a
// video render. One Durable Object per sandbox name (see index.js). The app drives it through @app/client/sandbox.
import { APP_HOST, FILES_HOST } from "./lib.js";

const MINUTE = 60_000;
const text = (buffer) => new TextDecoder().decode(buffer);

export class SandboxRunner {
  constructor(ctx, app, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
    Object.assign(this, { ctx, app, sleep, container: ctx.container, storage: ctx.storage });
    if (this.container.running) ctx.blockConcurrencyWhile(() => this.keepUp());
  }

  // Cloudflare stops a container some time after its object was last used. Here the alarm decides when it ends.
  async keepUp() {
    const left = ((await this.storage.get("until")) || 0) - Date.now();
    await this.container.setInactivityTimeout(Math.min(Math.max(left, MINUTE), 360 * MINUTE));
  }

  async fetch(name, request) {
    const url = new URL(request.url), action = url.pathname.split("/")[2] || "";
    try {
      if (action === "open") return Response.json(await this.open(name, await request.json()));
      if (action === "close") { await this.close(); return new Response(null, { status: 204 }); }
      if (!this.container.running) return new Response("this sandbox is not running", { status: 410 });
      if (action === "exec") return Response.json(await this.exec(await request.json()));
      if (action === "file") return await this.file(request.method, url.searchParams.get("path"), request.body);
      return new Response("not found", { status: 404 });
    } catch (e) {
      console.error(`${this.app.slug}: sandbox ${name}: ${e.message}`);
      return new Response(e.message, { status: this.container.running ? 500 : 410 });
    }
  }

  async open(name, { size, minutes, files }) {
    if (this.container.running) return { fresh: false };
    // Requests to the app go through the Worker, which says which sandbox is asking. No key is ever in here.
    await this.container.interceptOutboundHttp(APP_HOST, this.ctx.exports.FromSandbox({ props: { name } }));
    if (files) await this.container.interceptOutboundHttp(FILES_HOST, this.ctx.exports.Files);
    const until = Date.now() + minutes * MINUTE;
    await this.storage.put("until", until);
    await this.storage.setAlarm(until);
    this.container.start({ image: this.container.images.sandbox, instance: size || this.app.sandbox, entrypoint: ["sleep", "infinity"], enableInternet: true });
    await this.keepUp();
    for (let n = 0; ; n++) {
      try { await (await this.container.exec(["true"])).exitCode; break; } catch (e) { if (n >= 60) throw e; await this.sleep(500); }
    }
    return { fresh: true };
  }

  async exec({ command, timeout, env, cwd }) {
    const p = await this.container.exec(["timeout", "-k", "5", String(timeout), "bash", "-c", command], { env, cwd });
    const { stdout, stderr, exitCode } = await p.output();
    return { exit: exitCode, stdout: text(stdout), stderr: text(stderr) };
  }

  async file(method, path, body) {
    if (!path?.startsWith("/")) return new Response("path must start with /", { status: 400 });
    if (method === "PUT") {
      const p = await this.container.exec(["bash", "-c", 'mkdir -p "$(dirname "$1")" && cat >"$1"', "write", path], { stdin: body || new Response("").body, stderr: "combined" });
      const { stdout, exitCode } = await p.output();
      if (exitCode) throw new Error(`could not write ${path}: ${text(stdout)}`);
      return new Response(null, { status: 204 });
    }
    const there = await (await this.container.exec(["test", "-f", path])).exitCode;
    if (there !== 0) return new Response("no such file", { status: 404 });
    return new Response((await this.container.exec(["cat", path], { stderr: "ignore" })).stdout);
  }

  async close() {
    if (this.container.running) await this.container.destroy();
    await this.storage.deleteAlarm();
    await this.storage.deleteAll();
  }

  alarm() { return this.close(); }
}
