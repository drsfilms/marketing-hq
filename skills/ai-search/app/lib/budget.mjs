// What a run costs in US dollars, and the per-brand daily limit. Prices are the first endpoint's; a backup may be dearer.
import { engine, engineFits } from "./engines.mjs";
import { one } from "./db.mjs";

/** Reading one answer for brands, sentiment and wrong facts. */
export const READ_USD = 0.001;
export const answerUsd = (id) => (engine(id)?.usd ?? 0.01) + READ_USD;
/** One prompt on these engines. Coding-agent engines answer only developer prompts. */
export const answersUsd = (engines, p = {}) => engines.filter((e) => engineFits(e, p)).reduce((s, e) => s + answerUsd(e), 0);

// About what one job costs, or for `reanalyze` one answer and for `variants` one prompt. Runs are counted by their answers
// (jobs.mjs). A kind that is not here is free.
export const JOB_USD = {
  setup: 0.3, keywords: 0.28, prompts: 0.005, brief: 0.07, reanalyze: READ_USD, mine: 0.05, variants: 0.002, dev_prompts: 0.005, profiles: 0.05, compare: 0.12,
  trace: 0.2, outreach: 0.04, site: 0.002, draft: 0.07, agent_test: 1, threads: 0.12, outreach_check: 0.12, code_sources: 0.03, research_ideas: 0.07, docs_audit: 0.07,
};
export const estimate = (kind, n = 1) => (JOB_USD[kind] || 0) * n;
// Room for some backup endpoints, which are dearer. A job stops there and says so.
export const spendingLimit = (usd) => Math.ceil((usd * 2 + 0.25) * 100) / 100;

export async function spentToday(brandId) {
  return (await one("SELECT coalesce(sum(usd), 0)::float AS usd FROM spending WHERE brand_id = $1 AND at > date_trunc('day', now())", [brandId])).usd;
}

const r3 = (x) => Math.round(x * 1000) / 1000;
// Estimate for a run of all active prompts (or `prompts` of them) on the brand's engines.
export async function runEstimate(b, prompts = null) {
  const c = await one("SELECT count(*)::int AS n, count(*) FILTER (WHERE audience = 'dev')::int AS dev FROM prompts WHERE brand_id = $1 AND active", [b.id]);
  const n = prompts ?? c.n, devShare = c.n ? c.dev / c.n : 0;
  const per = (1 - devShare) * answersUsd(b.engines) + devShare * answersUsd(b.engines, { audience: "dev" });
  const spent = await spentToday(b.id), cap = Number(b.daily_cap) || 0;
  const perDay = { daily: 1, weekly: 1 / 7, rotate: 1 / 7 }[b.schedule] ?? 0;
  return {
    prompts: n, engines: b.engines, per_prompt: r3(per), usd: r3(n * per),
    schedule: b.schedule || "off", per_day_on_schedule: r3(n * per * perDay),
    daily_cap: cap || null, spent_today: r3(spent), left_today: cap ? r3(Math.max(0, cap - spent)) : null,
  };
}

// Keep whole prompts (all their engines) in order while they fit in what is left of today's limit.
export async function fitToCap(b, items) {
  const cap = Number(b.daily_cap) || 0;
  if (!cap) return { items, dropped: 0, left: null };
  let left = cap - (await spentToday(b.id));
  if (left <= 0) return { items: [], dropped: items.length, left: 0 };
  const byPrompt = new Map();
  for (const it of items) (byPrompt.get(it.prompt.id) || byPrompt.set(it.prompt.id, []).get(it.prompt.id)).push(it);
  const kept = [];
  for (const group of byPrompt.values()) {
    const cost = group.reduce((s, it) => s + answerUsd(it.engine), 0);
    if (cost > left) break;
    left -= cost;
    kept.push(...group);
  }
  return { items: kept, dropped: items.length - kept.length, left: r3(left) };
}

// Which prompts a "rotate" run asks today: each prompt once every 7 days, spread evenly.
export const rotateSlot = (date = new Date()) => Math.floor(date.getTime() / 864e5) % 7;
