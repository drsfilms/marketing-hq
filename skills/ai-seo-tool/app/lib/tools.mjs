// Every paid call goes through here: `find` for lookups on Monid (each has backup endpoints), `write` for language models on
// Cloudflare AI Gateway. Answers of `find` are cached in `lookups`, so a repeat is free. A call stays inside the job's
// spending limit and is written to `spending`, also when it fails.
//
// ctx = { projectId, jobId, budget }. `budget` is the shared client's Budget, in US dollars.
import { createHash, randomUUID } from "node:crypto";
import { ask, lookup } from "@app/client";
import { pool, one } from "./db.mjs";

export { Budget } from "@app/client";

const sha = (s) => createHash("sha1").update(s).digest("hex");

async function paid(ctx, what, call) {
  let usd = 0;
  try {
    const r = await call();
    usd = r.usd;
    return r;
  } catch (e) {
    usd = e.usd || 0;
    throw e;
  } finally {
    if (usd) {
      await pool.query("INSERT INTO spending (project_id, job_id, what, usd) VALUES ($1,$2,$3,$4)", [ctx.projectId || null, ctx.jobId || null, what, usd]);
      if (ctx.jobId) await pool.query("UPDATE jobs SET usd = usd + $2 WHERE id = $1", [ctx.jobId, usd]);
    }
  }
}

// Lookups in flight in this process, by cache key. A second caller for the same uncached lookup waits for the
// first one instead of paying for it again. (The worker and the MCP tools share this process.)
const inflight = new Map();

/** The first good answer of these routes, or null when there is none. Kept for `ttlDays`; what a backup gave in part, one day. */
export async function find(ctx, what, routes, { ttlDays = 7 } = {}) {
  const { provider, endpoint, body, query, path } = routes[0];
  const key = sha(JSON.stringify([provider, endpoint, body, query, path]));
  const hit = await one("SELECT result, fetched_at > now() - interval '1 day' AS fresh FROM lookups WHERE key = $1 AND fetched_at > now() - ($2 || ' days')::interval", [key, String(ttlDays)]);
  if (hit && (hit.fresh || !hit.result?.partial)) return hit.result;
  if (inflight.has(key)) return inflight.get(key);
  const work = (async () => {
    // A job that starts over gets the answers it already paid for; a new job after the cache ran out asks again.
    const { output, usd } = await paid(ctx, what, () => lookup(routes, { key: `seo-${ctx.jobId ? `job${ctx.jobId}` : randomUUID()}-${key}`, budget: ctx.budget }));
    await pool.query(
      `INSERT INTO lookups (key, what, result, usd, fetched_at) VALUES ($1,$2,$3,$4,now())
       ON CONFLICT (key) DO UPDATE SET result = $3, usd = $4, fetched_at = now()`, [key, what, JSON.stringify(output), usd]);
    return output;
  })();
  inflight.set(key, work);
  try { return await work; } finally { inflight.delete(key); }
}

/** `find` for a part the run can do without: null when every endpoint fails. */
export const maybe = (ctx, what, routes, o) => find(ctx, what, routes, o).catch((e) => { console.error(what, e.message); return null; });

/** The same question every time it is asked, for answers that differ each time. `key` names this one ask. */
export const fresh = async (ctx, what, routes, key) => (await paid(ctx, what, () => lookup(routes, { key: `seo-job${ctx.jobId}-${key}`, budget: ctx.budget }))).output;

/** One model call → its text, or with `json` the value it answers. */
export async function write(ctx, what, prompt, { json = false } = {}) {
  const r = await paid(ctx, what, () => ask({ prompt, json, budget: ctx.budget }));
  return json ? r.data : r.text.trim();
}

// Run fn over items with at most n in flight.
export async function lanes(items, n, fn) {
  let next = 0;
  const lane = async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
}
