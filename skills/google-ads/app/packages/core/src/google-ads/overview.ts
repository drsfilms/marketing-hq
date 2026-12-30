import { sql } from "kysely";
import { coreEnv } from "../config";
import { getDb } from "../db/index";
import { shift } from "./dates";
import { getScoreboard, dailySpend } from "./scoreboard";
import { getServingHealth } from "./health";
import { freshness, stateRows } from "./sync";
import { connectionProblems, copyReady, roles } from "./settings";
import { hasPrice, priceWarning, type CampaignRole, type ClientConfig } from "./types";
import type { ScoreboardRow } from "./scoreboard";

export type KpiTotals = {
  spend: number;
  clicks: number;
  impressions: number;
  conversions: number;
  cpa: number | null;
};

export function emptyTotals(): KpiTotals {
  return { spend: 0, clicks: 0, impressions: 0, conversions: 0, cpa: null };
}

export function sumRows(rows: ScoreboardRow[]): KpiTotals {
  const spend = rows.reduce((total, row) => total + row.spend, 0);
  const clicks = rows.reduce((total, row) => total + row.clicks, 0);
  const impressions = rows.reduce((total, row) => total + row.impressions, 0);
  const conversions = rows.reduce((total, row) => total + row.conversions, 0);
  return {
    spend,
    clicks,
    impressions,
    conversions,
    cpa: conversions > 0 ? spend / conversions : null,
  };
}

export function totalsForWindow(
  rows: ScoreboardRow[],
  windowDays: number,
): KpiTotals {
  return sumRows(rows.filter((row) => row.windowDays === windowDays));
}

export type CampaignBreakdown = {
  campaignId: string;
  campaign: CampaignRole | "other";
  campaignName: string;
  d7: KpiTotals;
  d30: KpiTotals;
};

export function campaignBreakdown(rows: ScoreboardRow[]): CampaignBreakdown[] {
  const ids = [...new Set(rows.map((row) => row.campaignId))];
  return ids
    .map((campaignId) => {
      const scoped = rows.filter((row) => row.campaignId === campaignId);
      const first = scoped[0];
      return {
        campaignId,
        campaign: first?.campaign ?? "other",
        campaignName: first?.campaignName || campaignId,
        d7: sumRows(scoped.filter((row) => row.windowDays === 7)),
        d30: sumRows(scoped.filter((row) => row.windowDays === 30)),
      };
    })
    .sort((a, b) => b.d30.spend - a.d30.spend);
}

async function campaignWarnings(s: ClientConfig, campaigns: { id: string; name: string; status: string }[], through: string | null) {
  if (!through) return [];
  const start = shift(through, -89);
  const { rows } = await sql<{ id: string; last: string | null; spent: boolean; gap: boolean }>`
    select data->>'campaignId' as id,
      max(day) filter (where (data->>'impressions')::float8 > 0) as last,
      bool_or((data->>'cost')::float8 > 0) as spent,
      max(day) <= ${shift(through, -3)} and
        bool_or(day > ${shift(through, -10)} and (data->>'cost')::float8 > 0) as gap
    from google_ads_daily where source = ${s.google_ads.customer_id} and report = 'campaignDays'
      and day between ${start} and ${through} group by 1`.execute(getDb());
  const stats = new Map(rows.map((r) => [r.id, r]));
  const chosen = roles.map((role) => s.campaigns[`${role}_campaign_id`]);
  const warnings: string[] = [];
  for (const c of campaigns) {
    const r = stats.get(c.id);
    if (r?.last === through || (!chosen.includes(c.id) && !(c.status === "ENABLED" && r?.spent))) continue;
    warnings.push(`${c.name} · No impressions since ${r?.last ? shift(r.last, 1) : start}${r?.gap ? ". Three days of rows are missing." : ""}`);
  }
  return warnings;
}

export async function overview(s: ClientConfig) {
  const source = s.google_ads.customer_id;
  const sync = await freshness(source);
  const campaigns = await stateRows(source, "campaigns");
  const groups = await stateRows(source, "adGroups");
  const keywords = await stateRows(source, "keywords");
  const missing = connectionProblems(s);
  if (!s.models.every(hasPrice)) missing.push(priceWarning);
  if (!coreEnv().CLOUDFLARE_ACCOUNT_ID) missing.push("Set CLOUDFLARE_ACCOUNT_ID for AI Gateway.");
  if (!sync.account) missing.push("Sync the account.");
  else if (sync.stale) missing.push("Sync again. Some reports are old or incomplete.");
  if (!s.display_name || !s.product_one_liner || !s.relevance.product_context) missing.push("Enter the name, product and search intent in Settings.");
  for (const role of roles) {
    if (!campaigns.some((c) => c.id === s.campaigns[`${role}_campaign_id`])) missing.push(`Pick the ${role === "brand_protection" ? "Brand" : role === "testing" ? "Testing" : "Winners"} campaign.`);
  }
  if (!copyReady(s)) missing.push("Add a landing page, three distinct headlines and two descriptions.");
  if (!keywords.some((k) => k.campaignId === s.campaigns.testing_campaign_id && !k.negative && k.status === "ENABLED" && k.adGroupStatus === "ENABLED")) {
    missing.push("Add the first keywords to an enabled Testing group.");
  }
  const { rows } = await getScoreboard(s, [7, 30], "campaign", 0, sync);
  const periods = await Promise.all([7, 30].map(async (days) => ({
    days, now: totalsForWindow(rows, days), before: totalsForWindow((await getScoreboard(s, [days], "campaign", days, sync)).rows, days),
  })));
  const warnings = await campaignWarnings(s, campaigns, sync.through);
  return { missing, sync: { ...sync, warnings }, campaigns, groups, periods, breakdown: campaignBreakdown(rows), daily: await dailySpend(source, sync.through),
    health: await getServingHealth(s, sync) };
}
