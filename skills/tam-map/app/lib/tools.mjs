// Every paid call goes through here: `find` for lookups on Monid (each step has backup endpoints), `write` for language
// models on Cloudflare AI Gateway. A call stays inside the job's budget and is written to the ledger, also when it fails.
//
// ctx = { ws_id, job_id, budget }. The runner makes one per job; `budget` is the shared client's Budget, in US dollars.
import { ask, lookup } from "@app/client";
import { askCopy } from "@app/client/writing";
import * as db from "./db.mjs";

export { BEST, Budget, FAST } from "@app/client";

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
    await db.spend({ ws_id: ctx.ws_id, job_id: ctx.job_id, what, usd });
  }
}

/** The first good answer of these routes, or null when there is none. The same key never pays twice. */
export const find = async (ctx, what, key, routes) => (await paid(ctx, what, () => lookup(routes, { key: `tam-${key}`, budget: ctx.budget }))).output;

/** One model call that answers JSON. */
// With `kind` and `pick` it is text that people will read: see client/writing.js.
export const write = async (ctx, what, { maxTokens = 6000, ...o }) => (await paid(ctx, what, () => (o.kind ? askCopy : ask)({ ...o, maxTokens, json: true, budget: ctx.budget }))).data;

// Run fn over items with at most n in flight.
export async function lanes(items, n, fn) {
  let next = 0;
  const lane = async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
}
