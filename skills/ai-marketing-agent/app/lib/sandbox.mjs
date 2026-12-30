// Where the agent works: one Cloudflare sandbox for each Slack thread, named after it, so two threads never share a disk.
// It stays warm for a few minutes after a run, for a quick reply in the same thread. The Worker marks every request that
// comes out of it with its name, and `sandboxName` ties that name to the thread's run. No key is ever in a sandbox.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as sandboxes from "@app/client/sandbox";
import { redact } from "./redact.mjs";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "sandbox");
const num = (v, d) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d);
let api = sandboxes;
/** Tests only: other sandboxes than the real ones. */
export const _setSandboxes = (fake) => { api = fake || sandboxes; };

export const LIFE_MIN = 120; // Cloudflare ends it then, whatever happens to this app
export const cfg = {
  available: () => api.available(),
  idleMin: () => num(process.env.SANDBOX_IDLE_MIN, 5),
  runMin: () => num(process.env.RUN_TIMEOUT_MIN, 25),
};

export const sandboxName = (threadKey) => `t-${crypto.createHash("sha256").update(String(threadKey)).digest("hex").slice(0, 32)}`;

// A sandbox keeps the image it was started from. After an update of the app, one from before takes no new run.
export const IMAGE_KEY = (() => {
  const hash = crypto.createHash("sha1");
  for (const f of fs.readdirSync(DIR).sort()) hash.update(f).update(fs.readFileSync(path.join(DIR, f)));
  return hash.digest("hex").slice(0, 12);
})();

const live = async (d, name) => (await d.q(
  `select *, extract(epoch from now() - created_at) / 60 as age from sandboxes where name = $1 and stopped_at is null order by id desc limit 1`, [name])).rows[0];

/** Start the agent of one run in its thread's sandbox. */
export async function launch(d, run) {
  if (!api.available()) throw new Error("the agent needs Cloudflare's sandboxes: deploy the app, or start it with `app.mjs dev`");
  const name = sandboxName(run.thread_key);
  for (let tries = 0; ; tries++) {
    const old = await live(d, name);
    // it must outlive this run
    if (old && (old.image_key !== IMAGE_KEY || Number(old.age) > LIFE_MIN - cfg.runMin() - 5)) await stopSandbox(d, old, old.image_key === IMAGE_KEY ? "retired" : "old image");
    const { fresh } = await api.open(name, { minutes: LIFE_MIN });
    if (fresh || !(await live(d, name))) {
      await d.q("update sandboxes set stopped_at = now(), note = 'ended' where name = $1 and stopped_at is null", [name]);
      await d.q("insert into sandboxes (name, image_key) values ($1, $2)", [name, IMAGE_KEY]);
    } else await d.q("update sandboxes set last_used_at = now() where name = $1 and stopped_at is null", [name]);
    try {
      const r = await api.exec(name, `mkdir -p /root/logs && cd /opt/agent && setsid nohup node worker.mjs > /root/logs/${run.id}.log 2>&1 < /dev/null & echo launched`, { env: { RUN_ID: run.id, RUN_TOKEN: run.token, HOME: "/root" } });
      if (!r.stdout.includes("launched")) throw new Error(r.stderr.slice(0, 300) || `exit ${r.exit}`);
      return name;
    } catch (e) {
      if (e.code !== "GONE" || tries) throw e;
      await d.q("update sandboxes set stopped_at = now(), note = 'ended' where name = $1 and stopped_at is null", [name]);
    }
  }
}

export async function stopSandbox(d, row, note) {
  await api.close(row.name).catch((e) => console.log(`stop ${row.name}: ${redact(e.message)}`));
  await d.q("update sandboxes set stopped_at = now(), note = $2 where id = $1", [row.id, note]);
}

/** Stop the sandboxes that nobody needs any more: idle, or started from an older image. */
export async function reapSandboxes(d) {
  const { rows } = await d.q(
    `select s.*, extract(epoch from now() - s.created_at) / 60 as age,
            -- idle since the last start in it, or the end of the last run in it, whichever is later
            extract(epoch from now() - greatest(s.last_used_at, coalesce((select max(coalesce(r.finished_at, r.heartbeat_at)) from runs r where r.sandbox = s.name), s.last_used_at))) / 60 as idle,
            (select count(*) from runs r where r.sandbox = s.name and r.status in ('starting','running','finishing'))::int as active
       from sandboxes s where s.stopped_at is null`,
  );
  for (const s of rows) {
    if (Number(s.age) >= LIFE_MIN) await d.q("update sandboxes set stopped_at = now(), note = 'ended' where id = $1", [s.id]);
    else if (s.active === 0 && s.image_key !== IMAGE_KEY) await stopSandbox(d, s, "old image");
    else if (s.active === 0 && Number(s.idle) > cfg.idleMin()) await stopSandbox(d, s, "idle");
  }
}

/** For the smoke test: start a sandbox from the agent's image, look at it, stop it. */
export async function probeSandbox() {
  const name = `smoke-${crypto.randomBytes(4).toString("hex")}`;
  try {
    await api.open(name, { minutes: 5 });
    return await api.exec(name, 'echo "node $(node --version), python $(python3 -c "import pandas;print(pandas.__version__)"), $(ls /opt/agent | tr "\\n" " ")"; tools');
  } finally {
    await api.close(name).catch(() => {});
  }
}
