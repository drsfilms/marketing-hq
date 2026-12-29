// What the agent costs, in US dollars.
//   models, tools:  a row in `spend` for each paid answer, written when it arrives.
//   sandbox:        running time at Cloudflare's list price. Cloudflare bills it, so this part is an estimate.
// Two limits: one for each request (a Budget that the model relay and every tool call check first) and one for each
// day (no new request starts after it, and a running one gets no more than what is left).
import { Budget } from "@app/client";
import { LIFE_MIN } from "./sandbox.mjs";

/** standard-2: 1 vCPU and 6 GB, https://developers.cloudflare.com/containers/pricing/ (read December 2026). */
export const SANDBOX_USD_PER_HOUR = 0.13;

/** One paid answer. The row and the run's own total are written together, or neither is. */
export async function book(d, runId, kind, usd, note = null) {
  if (!(usd > 0) || !Number.isFinite(usd)) return;
  await d.q(
    `with s as (insert into spend (kind, run_id, usd, note) values ($1, $2, $3, $4))
     update runs set usd = usd + $3 where id = $2`,
    [kind, runId, usd, note],
  );
}

/** What a run has cost: models, tools and its sandbox time. */
export function runCost(run, now = Date.now()) {
  const start = run.started_at ? new Date(run.started_at).getTime() : null;
  const end = run.finished_at ? new Date(run.finished_at).getTime() : now;
  return Number(run.usd || 0) + (start ? (Math.max(0, end - start) / 3_600_000) * SANDBOX_USD_PER_HOUR : 0);
}

const budgets = new Map(); // run id → Budget. After a restart it is made again from what was booked.
export async function budgetOf(d, runId, settings) {
  if (!budgets.has(runId)) {
    const today = await spentToday(d);
    const { rows } = await d.q("select usd from runs where id = $1", [runId]);
    const spent = Number(rows[0]?.usd || 0);
    if (!budgets.has(runId)) {
      const budget = new Budget(Math.min(settings.runLimit, spent + Math.max(0, settings.dayLimit - today.total)));
      budget.usd = spent;
      budgets.set(runId, budget);
    }
  }
  return budgets.get(runId);
}
export const dropBudget = (runId) => budgets.delete(runId);
/** Did this run use up what it may spend? (A cent or less is left.) */
export const usedUp = (runId) => { const b = budgets.get(runId); return Boolean(b && !b.fits(0.01)); };

const dayStart = (now) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/** { llm, tools, sandbox, total } US dollars since 00:00 UTC. */
export async function spentToday(d, now = new Date()) {
  const from = dayStart(now).toISOString(), to = now.toISOString();
  const { rows } = await d.q("select kind, sum(usd) as usd from spend where at >= $1 and at <= $2 group by 1", [from, to]);
  const of = (kind) => Number(rows.find((r) => r.kind === kind)?.usd || 0);
  const { rows: s } = await d.q(
    `select coalesce(sum(extract(epoch from (
        least(coalesce(stopped_at, $2::timestamptz), created_at + make_interval(mins => $3::int), $2::timestamptz) - greatest(created_at, $1::timestamptz)
      ))), 0) as secs
       from sandboxes
      where created_at < $2::timestamptz and least(coalesce(stopped_at, $2::timestamptz), created_at + make_interval(mins => $3::int)) > $1::timestamptz`,
    [from, to, LIFE_MIN],
  );
  const llm = of("llm"), tools = of("tool"), sandbox = (Number(s[0].secs) / 3600) * SANDBOX_USD_PER_HOUR;
  return { llm, tools, sandbox, total: llm + tools + sandbox };
}

export const fmtUsd = (usd) => (usd < 0.01 ? "under 1 cent" : `$${Number(usd).toFixed(2)}`);

/** Rows for the status page: per day and per person, last 7 days. */
export async function spendReport(d) {
  const by = async (what, order) => (await d.q(
    `select ${what} as label, count(*)::int as runs, sum(coalesce(cost, usd))::float as usd
       from runs where created_at > now() - interval '7 days' group by 1 order by ${order} limit 20`)).rows;
  return {
    days: await by("to_char(date_trunc('day', created_at at time zone 'UTC'), 'YYYY-MM-DD')", "1 desc"),
    people: await by("coalesce(user_name, 'someone')", "3 desc nulls last"),
    sandboxUsdPerHour: SANDBOX_USD_PER_HOUR,
  };
}
