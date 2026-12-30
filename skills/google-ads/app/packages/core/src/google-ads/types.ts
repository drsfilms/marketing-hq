import { BEST, FAST } from "@app/client";
import { z } from "zod";
import { keepNameShaped, type DroppedNameList } from "./name-list";

// priceOf uses the highest rate for unknown names. Keep only the priced models.
const priced = new Set([...FAST, ...BEST, "openai/gpt-6.2-sol"]);
export const hasPrice = (model: string) => priced.has(model);
export const priceWarning = "Choose models with a known price in Settings.";
const id = z.string().trim().regex(/^(?:\d+(?:-\d+)*)?$/).transform((v) => v.replace(/-/g, "")).pipe(z.string().regex(/^([1-9]\d{0,19})?$/));
const customer = z.string().trim().transform((v) => v.replace(/[- ]/g, "")).pipe(z.string().regex(/^(\d{10})?$/, "Use ten digits."));
const text = z.string().trim().max(4000);
const ratio = z.number().min(0).max(1);
const days = z.number().int().min(1).max(90);
const campaignIdsSchema = z.object({
  testing_campaign_id: id,
  testing_campaign_name: text,
  winners_campaign_id: id,
  winners_campaign_name: text,
  brand_protection_campaign_id: id,
  brand_protection_campaign_name: text,
});

export const storedConfigSchema = z.object({
  display_name: text,
  product_one_liner: text,
  google_ads: z.object({
    customer_id: customer,
    login_customer_id: customer,
  }),
  campaigns: campaignIdsSchema,
  thresholds: z.object({
    target_cpa: z.number().nonnegative(),
    min_conversions: z.number().nonnegative(),
    waste_min_spend: z.number().nonnegative(),
    lookback_days: days,
    success_cpa_target: z.number().nonnegative(),
  }),
  winners_guardrails: z.object({
    target_cpa: z.number().nonnegative(),
    demote_min_spend: z.number().nonnegative(),
    demote_cpa_multiple: z.number().nonnegative(),
  }),
  budget: z.object({
    testing_share: ratio,
    winners_share: ratio,
    max_daily_shift_pct: ratio.max(0.25),
    max_total_daily_budget: z.number().nonnegative(),
  }),
  agent: z.object({
    loop_owns_promotions: z.boolean(),
    max_writes_per_run: z.number().int().min(0).max(200),
    max_api_operations_per_run: z.number().int().min(0).max(10000),
  }),
  safeguard: z.object({
    impressions_drop_pct: ratio,
    pacing_floor_pct: ratio,
    recent_days: days,
    baseline_days: days,
    min_baseline_impressions: z.number().nonnegative(),
  }),
  promotion: z.object({
    landing_page_url: z.union([z.literal(""), z.url({ protocol: /^https?$/ })]),
    // RSA copy only — own-brand matching uses display_name + brand_terms.
    brand_headline: text.max(30),
    descriptions: z.array(text.min(1).max(90)).max(4),
    headline_pool: z.array(text.min(1).max(30)).max(100),
    // refuse = do not bid (default). safe_copy = bid, but never put the
    // term in RSA headlines.
    competitor_policy: z.enum(["refuse", "safe_copy"]).default("refuse"),
    competitor_names: z.array(text).max(500).default([]),
    brand_terms: z.array(text).max(500).default([]),
  }),
  relevance: z.object({
    product_context: text,
    min_confidence: ratio,
  }),
  daily: z.boolean(),
  models: z.array(z.string().trim().regex(/^[a-z0-9-]+\/[a-zA-Z0-9_.-]+$/)).min(1).max(8),
  writes: z.object({ mode: z.enum(["off", "ask", "auto"]) }),
  seed: z.object({
    max_keywords: z.number().int().min(1).max(80),
    min_search_volume: z.number().int().min(0),
    match_type: z.enum(["PHRASE", "BROAD"]),
    location_code: z.number().int().positive(),
    language_code: z.string().regex(/^[a-z]{2,3}(?:[_-][A-Z]{2})?$/).transform((v) => v.replace("-", "_")),
    testing_ad_group_id: id,
    target: text,
  }),
});

// Old settings must still open so a person can replace an unpriced model.
export const clientConfigSchema = storedConfigSchema.refine((s) => s.models.every(hasPrice), {
  path: ["models"], message: priceWarning,
});

export type ClientConfig = z.infer<typeof clientConfigSchema>;
export type LoadedClientConfig = ClientConfig & {
  nameListDrops: DroppedNameList[];
};
export type CampaignRole = "testing" | "winners" | "brand";

export function parseClientConfig(raw: unknown): LoadedClientConfig {
  const parsed = storedConfigSchema.parse(raw);
  const competitor = keepNameShaped(
    parsed.promotion.competitor_names,
    "competitor_names",
  );
  const brand = keepNameShaped(parsed.promotion.brand_terms, "brand_terms");
  return {
    ...parsed,
    promotion: {
      ...parsed.promotion,
      competitor_names: competitor.kept,
      brand_terms: brand.kept,
    },
    nameListDrops: [
      { label: "competitor_names", entries: competitor.dropped },
      { label: "brand_terms", entries: brand.dropped },
    ].filter((row) => row.entries.length),
  };
}

export function campaignId(
  client: ClientConfig,
  role: CampaignRole,
): string | null {
  const id =
    role === "testing"
      ? client.campaigns.testing_campaign_id
      : role === "winners"
        ? client.campaigns.winners_campaign_id
        : client.campaigns.brand_protection_campaign_id;
  return id.trim() === "" ? null : id;
}

export function campaignRole(
  client: ClientConfig,
  id: string,
): CampaignRole | "other" {
  if (id === client.campaigns.testing_campaign_id) return "testing";
  if (id === client.campaigns.winners_campaign_id) return "winners";
  if (id === client.campaigns.brand_protection_campaign_id) return "brand";
  return "other";
}

export function words(value: string): string {
  return value.replace(/[\uFE00-\uFE0F\u20E3]/g, "").toLowerCase().normalize("NFC").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

export function normKey(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

