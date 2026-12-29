// @ts-nocheck
// Spending limits and small helpers. Paid calls go through @app/client: Monid for the ad libraries, screenshots and
// social posts, Cloudflare AI Gateway for the models.
import { ask, Budget, watch } from "@app/client";
import { coreEnv, numberEnv } from "./config";
import { one } from "./db/sql";
import { stills } from "./storage";

// The most one job may spend, in dollars, backups included.
export const pullBudget = () => new Budget(numberEnv(coreEnv().PULL_BUDGET_USD, 0.5)); // one ad library of one brand
export const adBudget = () => new Budget(0.15);
export const pageBudget = () => new Budget(0.15);
export const marketBudget = () => new Budget(numberEnv(coreEnv().RESEARCH_BUDGET_USD, 2));

/** What pulls, analysis and reports cost in the last 24 hours, and the most they may cost (DAILY_BUDGET_USD). */
export async function spending() {
  const r = await one(`SELECT (SELECT coalesce(sum(usd), 0) FROM pulls WHERE started_at > now() - interval '1 day')::float
    + (SELECT coalesce(sum(usd), 0) FROM ads WHERE heartbeat_at > now() - interval '1 day')::float
    + (SELECT coalesce(sum(usd), 0) FROM landing_pages WHERE heartbeat_at > now() - interval '1 day')::float
    + (SELECT coalesce(sum(usd), 0) FROM lp_reports WHERE created_at > now() - interval '1 day')::float usd`);
  const limit = numberEnv(coreEnv().DAILY_BUDGET_USD, 5);
  return { usd: r.usd, limit, over: r.usd >= limit };
}

// Run fn over items with at most n in flight.
export async function lanes(items, n, fn) {
  let next = 0;
  const lane = async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
}

const MAX_BYTES = 14 * 1024 * 1024; // one request to Gemini holds about 20 MB, and base64 adds a third
const picture = (m) => ({ type: "image_url", image_url: { url: `data:${m.type};base64,${Buffer.from(m.data).toString("base64")}` } });

/**
 * One JSON answer about a prompt with media. A video goes to a model that watches it with sound. When that fails, six
 * frames of it go to the ordinary models. Pictures alone use the cheap models. Returns { data, usd, note }.
 *   videos  [{ data, type }] or [{ youtube }]     images  [{ data, type }]     tall  the picture is a whole page
 */
export async function look({ prompt, videos = [], images = [], tall = false, maxTokens = 12_000, budget }) {
  let usd = 0;
  const rest = [];
  let room = MAX_BYTES - videos.reduce((n, v) => n + (v.data?.length || 0), 0);
  for (const m of images) if (m.data.length <= room) { rest.push(m); room -= m.data.length; }
  if (videos.length || (tall && rest.length)) {
    try {
      const r = await watch({ prompt, media: [...videos, ...rest], json: true, maxTokens, budget });
      return { data: r.data, usd: r.usd };
    } catch (e) {
      usd += e.usd || 0;
      if (e.code === "BUDGET") throw Object.assign(e, { usd });
      console.warn(`the media could not be sent: ${String(e.message).slice(0, 200)}`);
    }
  }
  let note;
  let seen = tall ? [] : rest;
  if (videos.length) {
    const frames = videos[0].data ? await stills(videos[0].data) : [];
    note = frames.length ? "video not watched: judged from six frames, without sound" : "video not watched";
    seen = [...frames.map((data) => ({ data, type: "image/jpeg" })), ...rest];
  } else if (tall) note = "screenshot not read";
  try {
    const r = await ask({ prompt: [...seen.map(picture), { type: "text", text: note ? `${prompt}\n\n(${note}. Leave out what you cannot know.)` : prompt }], json: true, maxTokens, budget });
    return { data: r.data, usd: usd + r.usd, note };
  } catch (e) { throw Object.assign(e, { usd: usd + (e.usd || 0) }); }
}
