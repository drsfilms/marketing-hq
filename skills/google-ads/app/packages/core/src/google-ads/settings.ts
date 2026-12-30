import { BEST } from "@app/client";
import { connected } from "@app/client/google-ads";
import { coreEnv } from "../config";
import { getDb } from "../db/index";
import { json } from "./runs";
import { clientConfigSchema, parseClientConfig, type ClientConfig } from "./types";

export const DEFAULTS: ClientConfig = {
  client_key: "default",
  display_name: "",
  product_one_liner: "",
  google_ads: {
    customer_id: "",
    login_customer_id: ""
  },
  campaigns: {
    testing_campaign_id: "",
    testing_campaign_name: "",
    winners_campaign_id: "",
    winners_campaign_name: "",
    brand_protection_campaign_id: "",
    brand_protection_campaign_name: ""
  },
  thresholds: {
    target_cpa: 150,
    min_conversions: 1,
    waste_min_spend: 25,
    lookback_days: 30,
    success_cpa_target: 250
  },
  winners_guardrails: {
    target_cpa: 500,
    demote_min_spend: 300,
    demote_cpa_multiple: 2
  },
  budget: {
    testing_share: 0.2,
    winners_share: 0.8,
    max_daily_shift_pct: 0.1,
    max_total_daily_budget: 600
  },
  agent: {
    loop_owns_promotions: false,
    max_writes_per_run: 20,
    max_api_operations_per_run: 200
  },
  safeguard: {
    impressions_drop_pct: 0.5,
    pacing_floor_pct: 0.5,
    recent_days: 3,
    baseline_days: 7,
    min_baseline_impressions: 50
  },
  promotion: {
    landing_page_url: "",
    brand_headline: "",
    descriptions: [],
    headline_pool: [],
    competitor_policy: "refuse",
    competitor_names: [],
    brand_terms: []
  },
  relevance: {
    product_context: "",
    min_confidence: 0.6
  },
  writes: {
    mode: "off"
  },
  seed: {
    max_keywords: 25,
    min_search_volume: 10,
    match_type: "PHRASE",
    location_code: 2840,
    language_code: "en",
    testing_ad_group_id: "",
    target: ""
  },
  daily: false,
  models: [...BEST]
};

type Plain = Record<string, unknown>;
const plain = (v: unknown): v is Plain => !!v && typeof v === "object" && !Array.isArray(v);

function merge(base: unknown, patch: unknown, path = ""): unknown {
  if (!plain(base) || !plain(patch)) return patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(base, key)) throw new Error(`There is no setting "${path}${key}".`);
    out[key] = merge(base[key], value, path + key + ".");
  }
  return out;
}

export async function loadSettings(db = getDb()) {
  const row = await db.selectFrom("google_ads_settings").select("data").where("id", "=", 1).executeTakeFirstOrThrow();
  return clientConfigSchema.parse(merge(DEFAULTS, row.data));
}

export const loadClient = async () => parseClientConfig(await loadSettings());
export const live = () => coreEnv().WRITES_LIVE === "true";
export const mode = (s: ClientConfig) => live() ? s.writes.mode : "off";
export const roles = ["testing", "winners", "brand_protection"] as const;

export async function saveSettings(patch: unknown) {
  if (!plain(patch)) throw new Error("Settings must be an object.");
  return getDb().transaction().execute(async (tx) => {
    const row = await tx.selectFrom("google_ads_settings").select("data").where("id", "=", 1).forUpdate().executeTakeFirstOrThrow();
    const current = clientConfigSchema.parse(merge(DEFAULTS, row.data));
    const next = clientConfigSchema.parse(merge(current, patch));
    if (current.google_ads.customer_id !== next.google_ads.customer_id || current.client_key !== next.client_key) {
      const account = await tx.selectFrom("google_ads_state").select("source").where("report", "=", "account").executeTakeFirst();
      const busy = await tx.selectFrom("google_ads_runs").select("id").where("status", "=", "running").executeTakeFirst();
      if (account || busy) throw new Error("One account per app. Keep the customer and client key after sync.");
    }
    const ids = roles.map((r) => next.campaigns[`${r}_campaign_id`]).filter(Boolean);
    if (new Set(ids).size !== ids.length) throw new Error("Pick three different campaigns.");
    const campaigns = await tx.selectFrom("google_ads_state").select(["key", "data"])
      .where("source", "=", next.google_ads.customer_id).where("report", "=", "campaigns").execute();
    for (const role of roles) {
      const id = next.campaigns[`${role}_campaign_id`];
      const match = campaigns.find((c) => c.key === id);
      if (id && !match && id !== current.campaigns[`${role}_campaign_id`]) throw new Error("Pick a campaign from the last sync.");
      if (role !== "brand_protection" && match && (match.data as { channelType: string }).channelType !== "SEARCH") {
        throw new Error("Testing and Winners must be Search campaigns.");
      }
      next.campaigns[`${role}_campaign_name`] = (match?.data as { name?: string })?.name ?? "";
    }
    const pinned = next.seed.testing_ad_group_id;
    if (pinned && (pinned !== current.seed.testing_ad_group_id || next.campaigns.testing_campaign_id !== current.campaigns.testing_campaign_id)) {
      const row = await tx.selectFrom("google_ads_state").select("data").where("source", "=", next.google_ads.customer_id)
        .where("report", "=", "adGroups").where("key", "=", pinned).executeTakeFirst();
      const group = row?.data as { campaignId: string; status: string } | undefined;
      if (group?.campaignId !== next.campaigns.testing_campaign_id || group?.status !== "ENABLED") throw new Error("Pick an enabled Testing group.");
    }
    if (Math.abs(next.budget.testing_share + next.budget.winners_share - 1) > 1e-6) throw new Error("The two budget shares must add up to 1.");
    await tx.updateTable("google_ads_settings").set({ data: json(next), updated_at: new Date() }).where("id", "=", 1).execute();
    return next;
  });
}

export function connectionProblems(s: ClientConfig) {
  const manager = s.google_ads.login_customer_id;
  return [
    !connected() && "Set GOOGLE_ADS_CREDENTIALS.",
    !s.google_ads.customer_id && "Enter the customer ID in Settings.",
    manager && manager !== coreEnv().GOOGLE_ADS_LOGIN_CUSTOMER_ID?.replace(/[- ]/g, "") && "Match the manager ID to GOOGLE_ADS_LOGIN_CUSTOMER_ID.",
  ].filter((v): v is string => Boolean(v));
}

export function copyReady(s: ClientConfig) {
  const p = s.promotion;
  return Boolean(p.landing_page_url && p.brand_headline && p.descriptions.length >= 2 &&
    new Set([p.brand_headline, ...p.headline_pool].map((h) => h.toLowerCase())).size >= 3);
}
