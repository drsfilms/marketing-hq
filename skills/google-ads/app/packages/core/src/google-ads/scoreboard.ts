import { sql } from "kysely";
import { getDb } from "../db/index";
import { shift } from "./dates";
import { freshness, stateRows } from "./sync";
import { campaignId, campaignRole, words, type CampaignRole, type ClientConfig } from "./types";

type Stats = { spend: number; impressions: number; clicks: number; conversions: number; cpa: number | null };
export type ScoreboardRow = Stats & {
  windowDays: number; campaign: CampaignRole | "other"; campaignId: string; campaignName: string;
  adGroupId?: string; adGroupName?: string; dailyBudget?: number | null;
};
const totals = sql`sum((data->>'cost')::float8) spend, sum((data->>'impressions')::float8) impressions,
  sum((data->>'clicks')::float8) clicks, sum((data->>'conversions')::float8) conversions,
  sum((data->>'cost')::float8) / nullif(sum((data->>'conversions')::float8),0) cpa`;

export async function getScoreboard(s: ClientConfig, windows: number[], groupBy: "campaign" | "ad_group", offset = 0,
  sync?: Awaited<ReturnType<typeof freshness>>) {
  const source = s.google_ads.customer_id;
  const { through, age, stale } = sync ?? await freshness(source);
  const end = through && shift(through, -offset);
  const rows: ScoreboardRow[] = [];
  const groups = groupBy === "ad_group";
  const campaigns = await stateRows(source, "campaigns");
  if (end) for (const windowDays of new Set(windows)) {
    const result = await sql<ScoreboardRow>`select data->>'campaignId' "campaignId", max(data->>'campaignName') "campaignName",
      ${groups ? sql`data->>'adGroupId' "adGroupId", max(data->>'adGroupName') "adGroupName",` : sql``}
      ${totals} from google_ads_daily where source = ${source} and report = ${groups ? "adGroupDays" : "campaignDays"}
      and day > ${shift(end, -windowDays)} and day <= ${end} group by 1 ${groups ? sql`,3` : sql``} order by spend desc`.execute(getDb());
    for (const row of result.rows) {
      const c = campaigns.find((c) => c.id === row.campaignId);
      rows.push({ ...row, windowDays, campaign: campaignRole(s, row.campaignId), campaignName: c?.name ?? row.campaignName, dailyBudget: c?.budgetAmount });
    }
  }
  return { asOfDate: end, age, stale, rows };
}

export async function dailySpend(source: string, end: string | null) {
  if (!end) return [];
  const { rows } = await sql<{ date: string; spend: number }>`select day as date, sum((data->>'cost')::float8) spend
    from google_ads_daily where source = ${source} and report = 'campaignDays' and day > ${shift(end, -30)} and day <= ${end} group by day`.execute(getDb());
  return Array.from({ length: 30 }, (_, i) => {
    const date = shift(end, i - 29);
    return { date, spend: rows.find((r) => r.date === date)?.spend ?? 0 };
  });
}

async function termsThrough(source: string) {
  return (await getDb().selectFrom("sync_state").select("through_day")
    .where("source", "=", source).where("report", "=", "searchTermDays").executeTakeFirst())?.through_day;
}

export async function listSearchTerms(s: ClientConfig, input: {
  campaign?: CampaignRole; lookbackDays: number; sort: "spend" | "conversions" | "cpa";
  conversions?: "any" | "converters" | "zero"; minSpend?: number; limit?: number; term?: string; offset?: number;
}) {
  const source = s.google_ads.customer_id;
  const through = await termsThrough(source);
  if (!through) return [];
  const order = input.sort === "conversions" ? sql`conversions desc, spend desc` : input.sort === "cpa" ? sql`cpa desc nulls first` : sql`spend desc`;
  const { rows } = await sql<Stats & { term: string; campaignId: string; adGroupId: string; adGroupName: string }>`
    select * from (
      select data->>'searchTerm' term, data->>'campaignId' "campaignId", data->>'adGroupId' "adGroupId", max(data->>'adGroupName') "adGroupName", ${totals}
      from google_ads_daily where source = ${source} and report = 'searchTermDays'
      and day > ${shift(through, -input.lookbackDays)} and day <= ${through}
      ${input.campaign ? sql`and data->>'campaignId' = ${campaignId(s, input.campaign)}` : sql``}
      ${input.term ? sql`and ${termWords} = ${words(input.term)}` : sql``}
      group by 1,2,3
    ) t where spend >= ${input.minSpend ?? 0}
    ${input.conversions === "zero" ? sql`and conversions = 0` : input.conversions === "converters" ? sql`and conversions > 0` : sql``}
    order by ${order}, term, "campaignId", "adGroupId" limit ${Math.min(input.limit ?? 50, 100)} offset ${input.offset ?? 0}`.execute(getDb());
  return rows.map((r) => ({ ...r, campaign: campaignRole(s, r.campaignId) }));
}

const termWords = sql`trim(regexp_replace(lower(data->>'searchTerm'), '[^[:alnum:]]+', ' ', 'g'))`;

export async function testingTotals(s: ClientConfig, term: string) {
  const source = s.google_ads.customer_id;
  const through = await termsThrough(source);
  if (!through || !words(term)) return;
  const { rows } = await sql<Stats>`select ${totals} from google_ads_daily
    where source = ${source} and report = 'searchTermDays'
    and day > ${shift(through, -30)} and day <= ${through}
    and data->>'campaignId' = ${campaignId(s, "testing")} and ${termWords} = ${words(term)}
    having count(*) > 0`.execute(getDb());
  return rows[0];
}

// A family must have enough spend and no conversions. A group cannot use another group's spend.
export async function waste(s: ClientConfig, input: {
  campaign: "testing" | "winners"; term: string; adGroupId?: string; matchType: "EXACT" | "PHRASE";
}) {
  const source = s.google_ads.customer_id;
  const through = await termsThrough(source);
  if (!through) return false;
  const term = words(input.term);
  if (!term) return false;
  if (input.campaign === "winners" && (await listSearchTerms(s, {
    campaign: "winners", term: input.term, lookbackDays: 30, sort: "conversions", conversions: "converters",
  })).length) return false;
  const { rows } = await sql<{ spend: number; conversions: number; recent: number; days: number }>`select
    coalesce(sum((data->>'cost')::float8),0) spend, coalesce(sum((data->>'conversions')::float8),0) conversions,
    count(distinct day) filter (where day < ${through} and (data->>'cost')::float8 > 0)::int days,
    coalesce(sum((data->>'cost')::float8) filter (where day = ${through}),0) recent
    from google_ads_daily where source = ${source} and report = 'searchTermDays'
    and day > ${shift(through, -30)} and day <= ${through}
    and data->>'campaignId' = ${campaignId(s, input.campaign)}
    ${input.campaign === "winners" ? sql`and data->>'adGroupId' = ${input.adGroupId}` : sql``}
    and ${input.matchType === "EXACT" ? sql`${termWords} = lower(${term})` : sql`strpos(' ' || ${termWords} || ' ', lower(${" " + term + " "})) > 0`}`.execute(getDb());
  const { spend, conversions, recent, days } = rows[0];
  const spike = recent >= s.thresholds.waste_min_spend / 2 && (!days || recent > 2 * (spend - recent) / days);
  return spend > 0 && conversions === 0 && (spend >= s.thresholds.waste_min_spend || spike);
}
