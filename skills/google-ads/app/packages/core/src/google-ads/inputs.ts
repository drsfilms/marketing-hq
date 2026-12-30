import { z } from "zod";

const id = z.string().regex(/^[1-9]\d{0,19}$/);
const reason = z.string().trim().min(1).max(1000);
const campaign = z.enum(["testing", "winners"]);
const group = { campaign: z.literal("winners"), adGroupId: id, reason };
const term = z.string().trim().min(1).max(80).refine((t) => t.split(/\s+/).length <= 10);
const daily = z.number().positive().max(1e8).multipleOf(0.01);

export const changes = {
  add_negative: z.strictObject({ campaign, scope: z.enum(["campaign", "ad_group"]), adGroupId: id.optional(), term, matchType: z.enum(["EXACT", "PHRASE"]), reason }),
  remove_negative: z.strictObject({ campaign, resourceName: z.string().regex(/^customers\/\d{10}\/(campaignCriteria|adGroupCriteria)\/\d+~\d+$/), reason }),
  promote_search_term: z.strictObject({ term, reason }),
  pause_ad_group: z.strictObject(group),
  rebalance_budgets: z.strictObject({ testingDaily: daily, winnersDaily: daily, reason }),
};

export const manual = {
  seed_testing_keywords: z.strictObject({ terms: z.array(term).min(1).max(500), reason }),
  resume_ad_group: z.strictObject(group),
};
export const read = {
  memory_get: z.strictObject({ keys: z.array(z.string().max(100)).max(20).optional() }),
  memory_set: z.strictObject({ key: z.enum(["baselines", "watch_items", "changes_log", "gotchas"]), value: z.string().max(8000) }),
  get_scoreboard: z.strictObject({ windows: z.array(z.number().int().min(1).max(90)).min(1).max(5), groupBy: z.enum(["campaign", "ad_group"]) }),
  list_search_terms: z.strictObject({ campaign: z.enum(["testing", "winners", "brand"]), lookbackDays: z.union([z.literal(7), z.literal(30), z.literal(90)]),
    sort: z.enum(["spend", "conversions", "cpa"]), conversions: z.enum(["any", "converters", "zero"]).optional(), minSpend: z.number().nonnegative().optional(), limit: z.number().int().min(1).max(100).optional() }),
  list_keywords: z.strictObject({ campaign, kind: z.enum(["positives", "negatives", "both"]) }),
  get_serving_health: z.strictObject({}),
  classify_terms: z.strictObject({ terms: z.array(z.string().max(250)).max(80) }),
};
