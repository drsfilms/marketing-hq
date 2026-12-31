// Every paid call goes through here: `find` for lookups on Monid (each has backup endpoints), `write` for language models on
// Cloudflare AI Gateway. Answers of `find` are cached in `lookups`, so a repeat is free. A call stays inside the job's
// spending limit and is written to `spending`, also when it fails.
//
// ctx = { brandId, jobId, budget }. `budget` is the shared client's Budget, in US dollars.
import { createHash, randomUUID } from "node:crypto";
import { ask, BEST, FAST, lookup } from "@app/client";
import { askCopy } from "@app/client/writing";
import { page, webSearch } from "@app/client/steps";
import { pool, one } from "./db.mjs";

export { Budget } from "@app/client";

const sha = (s) => createHash("sha1").update(s).digest("hex");

export async function book(ctx, what, usd) {
  if (!usd) return;
  await pool.query("INSERT INTO spending (brand_id, job_id, what, usd) VALUES ($1,$2,$3,$4)", [ctx.brandId || null, ctx.jobId || null, what, usd]);
  if (ctx.jobId) await pool.query("UPDATE jobs SET usd = usd + $2 WHERE id = $1", [ctx.jobId, usd]);
}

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
    await book(ctx, what, usd);
  }
}

// Lookups in flight in this process, by cache key. A second caller for the same uncached lookup waits for the
// first one instead of paying for it again. (The worker and the MCP tools share this process.)
const inflight = new Map();

/** The first good answer of these routes, or null when there is none. Kept for `ttlDays` (0: always asked again); what a backup gave in part, one day. */
export async function find(ctx, what, routes, { ttlDays = 7 } = {}) {
  const { provider, endpoint, body, query, path } = routes[0];
  const key = sha(JSON.stringify([provider, endpoint, body, query, path]));
  const hit = ttlDays && await one("SELECT result, fetched_at > now() - interval '1 day' AS fresh FROM lookups WHERE key = $1 AND fetched_at > now() - ($2 || ' days')::interval", [key, String(ttlDays)]);
  if (hit && (hit.fresh || !hit.result?.partial)) return hit.result;
  if (inflight.has(key)) return inflight.get(key);
  const work = (async () => {
    // A job that starts over gets the answers it already paid for; a new job after the cache ran out asks again.
    const { output, usd } = await paid(ctx, what, () => lookup(routes, { key: `ais-${ctx.jobId ? `job${ctx.jobId}` : randomUUID()}-${key}`, budget: ctx.budget }));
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

/** The same question every time it is asked, for answers that differ each time. `key` names this one ask inside the job. */
export const fresh = async (ctx, what, routes, key) => (await paid(ctx, what, () => lookup(routes, { key: `ais-${ctx.jobId ? `job${ctx.jobId}` : randomUUID()}-${key}`, budget: ctx.budget }))).output;

/** Google results: [{ title, url, snippet, domain, position }]. */
export const search = async (ctx, q, num = 10, ttlDays = 7) => (await find(ctx, "search", webSearch({ q, num }), { ttlDays })) || [];
/** A page as text, run in a browser, or "" when it is empty. */
export const readText = async (ctx, url, ttlDays = 7) => (await find(ctx, "page read", page(url), { ttlDays }))?.text || "";

/** One model call → its text, or with `json` the value it answers. `best` takes the stronger models. `kind` is for text
 * that is published or sent, see client/writing.js; with `json`, `pick` names the texts. */
export async function write(ctx, what, prompt, { json = false, best = false, kind, pick, maxTokens = 4000 } = {}) {
  const r = await paid(ctx, what, () => (kind ? askCopy({ kind, pick, prompt, json, maxTokens, budget: ctx.budget }) : ask({ prompt, json, model: best ? BEST : FAST, maxTokens, budget: ctx.budget })));
  return json ? r.data : r.text.trim();
}
/** A model asked as itself → { text, model }. */
export const talk = (ctx, what, o) => paid(ctx, what, () => ask({ ...o, budget: ctx.budget }));

// Run fn over items with at most n in flight.
export async function lanes(items, n, fn) {
  let next = 0;
  const lane = async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
}
