import { asDateString, num } from "./dates";
import type { CampaignRole, ClientConfig } from "./types";
import { campaignId, campaignRole, wordKey } from "./types";
import { quoteNumericId, schemaFromClient, reportsQuery } from "./reports";

export type SearchTermRow = {
  term: string;
  campaign: CampaignRole | "other";
  campaignId: string;
  adGroupId: string | null;
  adGroupName: string | null;
  spend: number;
  clicks: number;
  impressions: number;
  conversions: number;
  cpa: number | null;
};

export type SearchTermConversions = "any" | "converters" | "zero";

export async function listSearchTerms(
  client: ClientConfig,
  input: {
    campaign: CampaignRole;
    lookbackDays: 7 | 30 | 90;
    sort: "spend" | "conversions" | "cpa";
    conversions?: SearchTermConversions;
    minSpend?: number;
    limit?: number;
    promotionTerm?: string;
  },
): Promise<SearchTermRow[]> {
  const schema = schemaFromClient(client);
  if (!schema) return [];

  const scopedId = campaignId(client, input.campaign);
  // An unconfigured role must not drop the campaign filter: that would
  // return ACCOUNT-WIDE terms, which the agent could mistake for Testing/Winners data. No id → no rows.
  if (!scopedId) return [];
  const maxRes = await reportsQuery(
    `SELECT max(date)::text AS max_d FROM (SELECT complete_day+1 AS date FROM sync_state
      JOIN ad_accounts USING(source,account) WHERE source='google' AND report='searchTermDays') days`,
  );
  const asOf = asDateString(maxRes.results[0]?.max_d);
  if (!asOf) return [];

  const params: unknown[] = [asOf,input.lookbackDays,quoteNumericId(scopedId,"campaign id")];
  const filters = ["date > $1::date - $2::int","date <= $1::date","campaign_id = $3"];
  const promotion = input.promotionTerm !== undefined;
  const having: string[] = [];
  if (input.conversions === "converters") having.push("sum(conversions) > 0");
  if (input.conversions === "zero") having.push("sum(conversions) = 0");
  if (
    typeof input.minSpend === "number" &&
    Number.isFinite(input.minSpend)
  ) {
    having.push("sum(cost_micros)/1e6 >= $4");
    params.push(input.minSpend);
  }

  if (promotion) filters.push(`search_words=$${params.push(wordKey(input.promotionTerm!))}`);
  const order =
    input.sort === "conversions"
      ? "conversions DESC, spend DESC"
      : input.sort === "cpa"
        ? "coalesce(sum(cost_micros)/1e6/nullif(sum(conversions),0),1e12) DESC"
        : "spend DESC";

  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const havingSql = having.length > 0 ? `\n    HAVING ${having.join(" AND ")}` : "";
  const sql = `SELECT
      ${promotion ? "search_words" : "search_term"} AS term,
      campaign_id AS campaign_id,
      ${promotion ? "(array_agg(ad_group_id ORDER BY conversions DESC,cost_micros DESC,ad_group_id))[1]" : "ad_group_id"} AS ad_group_id,
      sum(cost_micros)/1e6 AS spend,
      sum(clicks) AS clicks,
      sum(impressions) AS impressions,
      sum(conversions) AS conversions
    FROM ${schema}.search_term_stats
    WHERE ${filters.join(" AND ")}
    GROUP BY 1, campaign_id${promotion ? "" : ", ad_group_id"}${havingSql}
    ORDER BY ${order}
    LIMIT $${params.push(limit)}`;

  const result = await reportsQuery(sql,params);
  return result.results.map((row) => {
    const spend = num(row.spend);
    const conversions = num(row.conversions);
    return {
      term: String(row.term ?? ""),
      campaign: campaignRole(client, String(row.campaign_id)),
      campaignId: String(row.campaign_id),
      adGroupId: row.ad_group_id ? String(row.ad_group_id) : null,
      adGroupName: null,
      spend,
      clicks: num(row.clicks),
      impressions: num(row.impressions),
      conversions,
      cpa: conversions > 0 ? spend / conversions : null,
    };
  });
}
