import { asDateString, computeReportsLagHours, num } from "./dates";
import type { CampaignRole, ClientConfig } from "./types";
import { campaignRole } from "./types";
import {
  isUnknownColumnError,
  schemaFromClient,
  reportsQuery,
} from "./reports";

export type ScoreboardRow = {
  windowDays: number;
  campaign: CampaignRole | "other";
  campaignId: string;
  campaignName?: string;
  adGroupId?: string;
  adGroupName?: string;
  spend: number;
  clicks: number;
  impressions: number;
  conversions: number;
  cpa: number | null;
};

export type Scoreboard = {
  generatedAt: string;
  asOfDate: string | null;
  reportsLagHours: number | null;
  rows: ScoreboardRow[];
  daily: { date: string; spend: number; conversions: number }[];
};

const campaignStatsMissingSynced = new Set<string>();

/** Test seam — the daily process keeps the probe result per schema. */
export function resetCampaignStatsSyncedProbe(): void {
  campaignStatsMissingSynced.clear();
}

type AggRow = {
  campaign_id: string;
  campaign_name?: string;
  ad_group_id?: string;
  ad_group_name?: string;
  spend: number;
  clicks: number;
  impressions: number;
  conversions: number;
};

function toRow(
  client: ClientConfig,
  windowDays: number,
  row: AggRow,
): ScoreboardRow {
  const campaignId = String(row.campaign_id);
  const conversions = num(row.conversions);
  const spend = num(row.spend);
  return {
    windowDays,
    campaign: campaignRole(client, campaignId),
    campaignId,
    campaignName: row.campaign_name,
    adGroupId: row.ad_group_id ? String(row.ad_group_id) : undefined,
    adGroupName: row.ad_group_name,
    spend,
    clicks: num(row.clicks),
    impressions: num(row.impressions),
    conversions,
    cpa: conversions > 0 ? spend / conversions : null,
  };
}

async function loadCampaignStatsAsOf(schema: string): Promise<{
  max_d: unknown;
  last_synced: unknown;
  grace_end?: unknown;
}> {
  if (campaignStatsMissingSynced.has(schema)) {
    const result = await reportsQuery(
      `SELECT max(date)::text AS max_d FROM ${schema}.campaign_stats`,
    );
    return { max_d: result.results[0]?.max_d, last_synced: undefined };
  }
  try {
    const result = await reportsQuery(
      `SELECT max(complete_day+1) FILTER (WHERE report='campaignDays')::text max_d,
        min((complete_day+2)::timestamp AT TIME ZONE zone) grace_end,
        CASE WHEN bool_or(last_error IS NOT NULL) THEN '1970-01-01'::timestamptz ELSE min(last_success) END last_synced
        FROM sync_state JOIN ad_accounts USING(source,account) WHERE source='google'
          AND report NOT IN ('assetLinks','assetGroupDays','videoAds')`,
    );
    return {
      max_d: result.results[0]?.max_d,
      last_synced: result.results[0]?.last_synced,
      grace_end: result.results[0]?.grace_end,
    };
  } catch (error) {
    if (!isUnknownColumnError(error)) throw error;
    campaignStatsMissingSynced.add(schema);
    const result = await reportsQuery(
      `SELECT max(date)::text AS max_d FROM ${schema}.campaign_stats`,
    );
    return { max_d: result.results[0]?.max_d, last_synced: undefined };
  }
}

function emptyBoard(): Scoreboard {
  return {
    generatedAt: new Date().toISOString(),
    asOfDate: null,
    reportsLagHours: null,
    rows: [],
    daily: [],
  };
}

/** Hours behind report sync and/or `max(date)`. Null if unknown. */
export async function getReportsLagHours(
  client: ClientConfig,
): Promise<number | null> {
  const schema = schemaFromClient(client);
  if (!schema) return null;
  const maxRes = await loadCampaignStatsAsOf(schema);
  return computeReportsLagHours({
    asOfDate: asDateString(maxRes.max_d),
    lastSynced: maxRes.last_synced,
    graceEnd: maxRes.grace_end,
  });
}

export async function getScoreboard(
  client: ClientConfig,
  windows: number[],
  groupBy: "campaign" | "ad_group",
): Promise<Scoreboard> {
  const schema = schemaFromClient(client);
  if (!schema) return emptyBoard();

  const maxRes = await loadCampaignStatsAsOf(schema);
  const asOf = asDateString(maxRes.max_d);
  const reportsLagHours = computeReportsLagHours({
    asOfDate: asOf,
    lastSynced: maxRes.last_synced,
    graceEnd: maxRes.grace_end,
  });

  if (!asOf) {
    return { ...emptyBoard(), reportsLagHours };
  }

  const sqlFor = (windowDays: number): string =>
    groupBy === "ad_group"
      ? `SELECT
            a.campaign_id AS campaign_id,
            max(h.name) AS campaign_name,
            a.id AS ad_group_id,
            max(ag.name) AS ad_group_name,
            sum(a.cost_micros)/1e6 AS spend,
            sum(a.clicks) AS clicks,
            sum(a.impressions) AS impressions,
            sum(a.conversions) AS conversions
          FROM ${schema}.ad_group_stats a
          LEFT JOIN ${schema}.campaign_history h
            ON h.id = a.campaign_id
          LEFT JOIN ${schema}.ad_group_history ag
            ON ag.id = a.id
          WHERE a.date > $1::date - $2::int
            AND a.date <= $1::date
          GROUP BY a.campaign_id, a.id`
      : `SELECT
            s.id AS campaign_id,
            max(h.name) AS campaign_name,
            sum(s.cost_micros)/1e6 AS spend,
            sum(s.clicks) AS clicks,
            sum(s.impressions) AS impressions,
            sum(s.conversions) AS conversions
          FROM ${schema}.campaign_stats s
          LEFT JOIN ${schema}.campaign_history h
            ON h.id = s.id
          WHERE s.date > $1::date - $2::int
            AND s.date <= $1::date
          GROUP BY s.id`;

  const [windowRows, dailyRes] = await Promise.all([
    Promise.all(
      windows.map(async (windowDays) => {
        const result = await reportsQuery(sqlFor(windowDays), [asOf,windowDays]);
        return result.results.map((row) =>
          toRow(client, windowDays, row as AggRow),
        );
      }),
    ),
    reportsQuery(`SELECT
      date::text AS date,
      sum(cost_micros)/1e6 AS spend,
      sum(conversions) AS conversions
    FROM ${schema}.campaign_stats
    WHERE date > $1::date - 30 AND date <= $1::date
    GROUP BY date
    ORDER BY date`,[asOf]),
  ]);

  return {
    generatedAt: new Date().toISOString(),
    asOfDate: asOf,
    reportsLagHours,
    rows: windowRows.flat(),
    daily: dailyRes.results.map((row) => ({
      date: String(row.date ?? ""),
      spend: num(row.spend),
      conversions: num(row.conversions),
    })),
  };
}
