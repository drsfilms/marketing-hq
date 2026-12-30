import {
  assessPromoteBrandGuard,
  BlockedTermsParseError,
  parseBlockedTerms,
  type BrandJudgeFn,
} from "./brand-guard";

import {
  addNegativeScopeError,
  blocksTargetKeyword,
  budgetCapExceeded,
  budgetStepExceeded,
  promoteLoopBlock,
  refuse,
  type WriteResult,
} from "./guards";
import { forCampaign, type Keywords, type Group } from "./keywords";
import type { testingTotals } from "./scoreboard";
import { copyReady } from "./settings";
import { campaignId, normKey, words, type ClientConfig } from "./types";

// Build the whole change before asking Google to validate or apply it.
export interface Draft {
  keywords: Keywords;
  groups: Group[];
  budgets: { campaignId: string; daily: number; resourceName: string }[];
  terms: typeof testingTotals;
  prepare: (operations: unknown[]) => void;
}

export type SeedSkip = { term: string; reason: string };

export type SeedWriteResult = WriteResult & {
  seeded: string[];
  skipped: SeedSkip[];
  adGroupId?: string;
  createdAdGroup: boolean;
};

function uniqueHeadlines(texts: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of texts) {
    const text = raw.trim();
    if (!text || text.length > 30) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function descriptions(client: ClientConfig) {
  return client.promotion.descriptions.filter((text) => text.length <= 90).slice(0, 2).map((text) => ({ text }));
}

export const RSA_MAX_HEADLINES = 15;

export function rsaHeadlineAssets(texts: string[]): { text: string; pinnedField?: string }[] {
  // Ads caps an RSA at 15 headlines; headline_pool has no upper bound.
  return uniqueHeadlines(texts)
    .slice(0, RSA_MAX_HEADLINES)
    .map((text, index) =>
      index === 0 ? { text, pinnedField: "HEADLINE_1" } : { text },
    );
}

function seedRefuse(
  blocked: WriteResult["blocked"],
  dryRun: boolean,
  error?: string,
): SeedWriteResult {
  return {
    ...refuse(blocked ?? "invalid_scope", dryRun, error),
    seeded: [],
    skipped: [],
    createdAdGroup: false,
  };
}

function cid(client: ClientConfig): string {
  return client.google_ads.customer_id.replace(/-/g, "");
}

export async function addNegative(
  ads: Draft,
  client: ClientConfig,
  input: {
    campaign: "testing" | "winners";
    scope: "campaign" | "ad_group";
    adGroupId?: string;
    term: string;
    matchType: "EXACT" | "PHRASE";
    dryRun: boolean;
  },
): Promise<WriteResult> {
  const scopeError = addNegativeScopeError(input.campaign, input.scope);
  if (scopeError) return refuse(scopeError, input.dryRun);

  const campaign = campaignId(client, input.campaign);
  if (!campaign) return refuse("campaigns_not_configured", input.dryRun);

  if (input.campaign === "winners") {
    if (input.matchType !== "EXACT" || !ads.groups.some((g) => g.id === input.adGroupId && g.campaignId === campaign && g.status === "ENABLED")) {
      return refuse("invalid_scope", input.dryRun, "Winners needs an enabled group and EXACT.");
    }
  }
  const targets = forCampaign(ads.keywords, campaign, "positives").positives;
  if (targets.some((row) => row.status === "ENABLED" && row.adGroupStatus === "ENABLED" &&
    (input.scope === "campaign" || row.adGroupId === input.adGroupId) &&
    blocksTargetKeyword(input.term, row.term, input.matchType))) {
    return refuse("blocks_target_keyword", input.dryRun);
  }

  const existing = forCampaign(ads.keywords, campaign, "negatives");
  const already = existing.negatives.some(
    (row) =>
      words(row.term) === words(input.term) &&
      row.matchType === input.matchType &&
      (input.scope === "campaign"
        ? row.scope === "campaign"
        : row.adGroupId === input.adGroupId),
  );
  if (already) {
    return {
      ok: true,
      applied: false,
      dryRun: input.dryRun,
      error: "already exists",
    };
  }

  const customer = cid(client);
  const operations =
    input.scope === "campaign"
      ? [
          {
            campaignCriterionOperation: {
              create: {
                campaign: `customers/${customer}/campaigns/${campaign}`,
                negative: true,
                keyword: { text: input.term, matchType: input.matchType },
              },
            },
          },
        ]
      : [
          {
            adGroupCriterionOperation: {
              create: {
                adGroup: `customers/${customer}/adGroups/${input.adGroupId}`,
                negative: true,
                keyword: { text: input.term, matchType: input.matchType },
              },
            },
          },
        ];

  ads.prepare(operations);
  return {
    ok: true,
    applied: false,
    dryRun: input.dryRun,
  };
}

export async function removeNegative(
  ads: Draft,
  client: ClientConfig,
  input: {
    campaign: "testing" | "winners";
    resourceName: string;
    dryRun: boolean;
  },
): Promise<WriteResult> {
  const campaign = campaignId(client, input.campaign);
  if (!campaign) return refuse("campaigns_not_configured", input.dryRun);

  const existing = forCampaign(ads.keywords, campaign, "negatives");
  const match = existing.negatives.find(
    (row) => row.resourceName === input.resourceName,
  );
  if (!match || match.scope === "shared" || !input.resourceName) {
    return refuse(
      "invalid_scope",
      input.dryRun,
      "resourceName not on this campaign",
    );
  }

  const isCampaign = match.scope === "campaign";
  const operations = isCampaign
    ? [{ campaignCriterionOperation: { remove: input.resourceName } }]
    : [{ adGroupCriterionOperation: { remove: input.resourceName } }];
  ads.prepare(operations);
  return {
    ok: true,
    applied: false,
    dryRun: input.dryRun,
  };
}

export type LoadBlockedTerms = () => Promise<string[]>;

async function defaultLoadBlockedTerms(): Promise<string[]> {
  const { memoryGet } = await import("./memory");
  const items = await memoryGet(["blocked_terms"]);
  return parseBlockedTerms(items[0]?.value ?? "");
}

async function loadBlockedPromoteTerms(
  loadBlocked?: LoadBlockedTerms,
): Promise<
  { ok: true; terms: string[] } | { ok: false; blocked: "blocked_terms_unreadable" | "blocked_terms_invalid"; error: string }
> {
  try {
    const terms = await (loadBlocked ?? defaultLoadBlockedTerms)();
    return { ok: true, terms };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "memory read failed";
    if (error instanceof BlockedTermsParseError) {
      return { ok: false, blocked: "blocked_terms_invalid", error: message };
    }
    return {
      ok: false,
      blocked: "blocked_terms_unreadable",
      error: `could not read blocked_terms: ${message}`,
    };
  }
}

export async function promoteSearchTerm(
  ads: Draft,
  client: ClientConfig,
  input: {
    term: string;
    dryRun: boolean;
    judge?: BrandJudgeFn;
    loadBlocked?: LoadBlockedTerms;
  },
): Promise<WriteResult> {
  const loopBlock = promoteLoopBlock(client.agent.loop_owns_promotions);
  if (loopBlock) return refuse(loopBlock, input.dryRun);
  const testing = campaignId(client, "testing");
  const winners = campaignId(client, "winners");
  if (!testing || !winners) {
    return refuse("campaigns_not_configured", input.dryRun);
  }

  const existing = forCampaign(ads.keywords, winners);
  if (
    existing.positives.some(
      (row) => words(row.term) === words(input.term),
    )
  ) {
    return {
      ok: true,
      applied: false,
      dryRun: input.dryRun,
      error: "already a Winners keyword",
    };
  }
  if (
    existing.negatives.some(
      (row) => words(row.term) === words(input.term),
    )
  ) {
    return refuse(
      "invalid_scope",
      input.dryRun,
      "blocked by an existing Winners negative",
    );
  }

  if (forCampaign(ads.keywords, testing).negatives.some((row) => words(row.term) === words(input.term))) {
    return refuse("invalid_scope", input.dryRun, "Already a Testing negative.");
  }

  const match = await ads.terms(client, input.term);
  if (!match || match.conversions <= 0 || match.conversions < client.thresholds.min_conversions) {
    return refuse(
      "below_threshold",
      input.dryRun,
      "not enough conversions on Testing in the last 30 days",
    );
  }
  if (match.cpa != null && match.cpa > client.thresholds.target_cpa) {
    return refuse(
      "below_threshold",
      input.dryRun,
      `CPA ${match.cpa.toFixed(2)} is above the ${client.thresholds.target_cpa} promotion bar`,
    );
  }

  const loaded = await loadBlockedPromoteTerms(input.loadBlocked);
  if (!loaded.ok) {
    return refuse(loaded.blocked, input.dryRun, loaded.error);
  }
  const brandGuard = await assessPromoteBrandGuard(client, {
    term: input.term,
    blockedTerms: loaded.terms,
    judge: input.judge,
  });
  if (brandGuard.blocked) {
    return refuse(brandGuard.blocked, input.dryRun, brandGuard.reason);
  }

  if (!copyReady(client)) return refuse("invalid_scope", input.dryRun, "Missing ad copy.");
  const customer = cid(client);
  const headlineSource = brandGuard.useTermAsHeadline && input.term.length <= 30
    ? [input.term, client.promotion.brand_headline, ...client.promotion.headline_pool]
    : [client.promotion.brand_headline, ...client.promotion.headline_pool];
  const headlines = rsaHeadlineAssets(headlineSource);
  if (headlines.length < 3) {
    return refuse(
      "invalid_scope",
      input.dryRun,
      brandGuard.useTermAsHeadline
        ? "need 3 unique RSA headlines (term + brand_headline + headline_pool)"
        : "need 3 unique RSA headlines (brand_headline + headline_pool)",
    );
  }
  const operations = [
    {
      campaignCriterionOperation: {
        create: {
          campaign: `customers/${customer}/campaigns/${testing}`,
          negative: true,
          keyword: { text: input.term, matchType: "EXACT" },
        },
      },
    },
    {
      adGroupOperation: {
        create: {
          resourceName: `customers/${customer}/adGroups/-1`,
          name: `EXACT | ${input.term}`.slice(0, 255),
          campaign: `customers/${customer}/campaigns/${winners}`,
          status: "ENABLED",
          type: "SEARCH_STANDARD",
        },
      },
    },
    {
      adGroupCriterionOperation: {
        create: {
          adGroup: `customers/${customer}/adGroups/-1`,
          status: "ENABLED",
          keyword: { text: input.term, matchType: "EXACT" },
        },
      },
    },
    {
      adGroupAdOperation: {
        create: {
          adGroup: `customers/${customer}/adGroups/-1`,
          status: "ENABLED",
          ad: {
            finalUrls: [client.promotion.landing_page_url],
            responsiveSearchAd: {
              headlines,
              descriptions: descriptions(client),
            },
          },
        },
      },
    },
  ];
  ads.prepare(operations);
  return {
    ok: true,
    applied: false,
    dryRun: input.dryRun,
  };
}

export async function pauseAdGroup(
  ads: Draft,
  client: ClientConfig,
  input: { adGroupId: string; dryRun: boolean; resume?: boolean },
): Promise<WriteResult> {
  const winners = campaignId(client, "winners");
  if (!winners) return refuse("campaigns_not_configured", input.dryRun);

  const groups = ads.groups.filter((g) => g.campaignId === winners);
  if (!groups.some((g) => g.id === input.adGroupId && g.status === (input.resume ? "PAUSED" : "ENABLED"))) {
    return refuse("invalid_scope", input.dryRun, "Check the Winners group and its status.");
  }
  if (!input.resume && groups.filter((g) => g.status === "ENABLED").length <= 1) return refuse("last_winners_group", input.dryRun);

  const customer = cid(client);
  ads.prepare(
    [
      {
        adGroupOperation: {
          update: {
            resourceName: `customers/${customer}/adGroups/${input.adGroupId}`,
            status: input.resume ? "ENABLED" : "PAUSED",
          },
          updateMask: "status",
        },
      },
    ],
  );
  return {
    ok: true,
    applied: false,
    dryRun: input.dryRun,
  };
}

export async function rebalanceBudgets(
  ads: Draft,
  client: ClientConfig,
  input: {
    testingDaily: number; winnersDaily: number; dryRun: boolean;
    start?: { testingDaily: number; winnersDaily: number };
    restore?: { testingDaily: number; winnersDaily: number };
  },
): Promise<WriteResult> {
  const testing = campaignId(client, "testing");
  const winners = campaignId(client, "winners");
  if (!testing || !winners) {
    return refuse("campaigns_not_configured", input.dryRun);
  }

  const brand = campaignId(client, "brand");
  const rows = ads.budgets;
  if (!brand || [testing, winners, brand].some((id) => !rows.some((r) => r.campaignId === id && r.daily > 0))) {
    return refuse("invalid_scope", input.dryRun, "Missing a daily budget.");
  }

  const current = (id: string) =>
    rows.find((item) => item.campaignId === id)?.daily ?? 0;
  const brandDaily = brand ? current(brand) : 0;

  const { testingDaily, winnersDaily, restore, start } = input;
  if (restore && (testingDaily !== restore.testingDaily || winnersDaily !== restore.winnersDaily)) {
    return refuse("invalid_scope", input.dryRun, "Only the previous amounts can be restored.");
  }
  const rises = testingDaily + winnersDaily > current(testing) + current(winners) + 1e-6;
  const cut = testingDaily <= current(testing) && winnersDaily <= current(winners) &&
    (testingDaily < current(testing) || winnersDaily < current(winners));
  if ((!restore && rises) || (!cut && budgetCapExceeded(testingDaily, winnersDaily, brandDaily, client.budget.max_total_daily_budget))) {
    return refuse("budget_cap", input.dryRun);
  }

  const step = client.budget.max_daily_shift_pct;
  // Undo measures the original move, including a full cut made yesterday.
  const exceeded = restore
    ? budgetStepExceeded(restore.testingDaily, current(testing), step) || budgetStepExceeded(restore.winnersDaily, current(winners), step)
    : budgetStepExceeded(start?.testingDaily ?? current(testing), testingDaily, step) ||
      budgetStepExceeded(start?.winnersDaily ?? current(winners), winnersDaily, step);
  if (exceeded) {
    return refuse("budget_step", input.dryRun);
  }

  const resource = (id: string) =>
    rows.find((item) => item.campaignId === id)?.resourceName;

  const testingBudget = resource(testing);
  const winnersBudget = resource(winners);
  if (!testingBudget || !winnersBudget) {
    return refuse(
      "invalid_scope",
      input.dryRun,
      "could not resolve campaign budgets",
    );
  }

  ads.prepare(
    [
      {
        campaignBudgetOperation: {
          update: {
            resourceName: testingBudget,
            amountMicros: Math.round(input.testingDaily * 1_000_000),
          },
          updateMask: "amountMicros",
        },
      },
      {
        campaignBudgetOperation: {
          update: {
            resourceName: winnersBudget,
            amountMicros: Math.round(input.winnersDaily * 1_000_000),
          },
          updateMask: "amountMicros",
        },
      },
    ],
  );
  return {
    ok: true,
    applied: false,
    dryRun: input.dryRun,
  };
}

const DISCOVERY_AD_GROUP = "Discovery";

function validSeedText(term: string): boolean {
  const text = term.trim();
  if (text.length === 0 || text.length > 80) return false;
  return text.split(/\s+/).length <= 10;
}

/**
 * Attach researched keywords to Testing. Reuses an existing enabled ad
 * group (or seed.testing_ad_group_id). If Testing has none, creates a
 * Discovery group + RSA in the same mutate. Skips terms already present
 * as positives or negatives. 
 */
export async function seedTestingKeywords(
  ads: Draft,
  client: ClientConfig,
  input: { terms: string[]; dryRun: boolean },
): Promise<SeedWriteResult> {
  const testing = campaignId(client, "testing");
  if (!testing) return seedRefuse("campaigns_not_configured", input.dryRun);

  const existing = forCampaign(ads.keywords, testing);
  const existingPositives = new Set(
    existing.positives.map((row) => words(row.term)),
  );
  const existingNegatives = new Set(
    existing.negatives.map((row) => words(row.term)),
  );

  const skipped: SeedSkip[] = [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.terms) {
    const term = normKey(raw);
    if (!term || !validSeedText(term)) {
      skipped.push({ term: raw, reason: "invalid keyword text" });
      continue;
    }
    if (seen.has(words(term))) {
      skipped.push({ term, reason: "duplicate in batch" });
      continue;
    }
    seen.add(words(term));
    if (existingPositives.has(words(term))) {
      skipped.push({ term, reason: "already a Testing positive" });
      continue;
    }
    if (existingNegatives.has(words(term))) {
      skipped.push({ term, reason: "blocked by a Testing negative" });
      continue;
    }
    unique.push(term);
  }

  const toCreate = unique.slice(0, client.seed.max_keywords);
  for (const term of unique.slice(client.seed.max_keywords)) {
    skipped.push({ term, reason: "over seed.max_keywords" });
  }

  if (toCreate.length === 0) {
    return {
      ok: true,
      applied: false,
      dryRun: input.dryRun,
      seeded: [],
      skipped,
      createdAdGroup: false,
      error: "nothing new to seed",
    };
  }

  const configuredGroup = client.seed.testing_ad_group_id.trim();
  const enabled = ads.groups.filter((g) => g.campaignId === testing && g.status === "ENABLED");
  if (configuredGroup && !enabled.some((g) => g.id === configuredGroup)) {
    return seedRefuse("invalid_scope", input.dryRun, "Pick an enabled Testing group.");
  }
  const existingGroupId = configuredGroup || enabled[0]?.id || "";
  if (existingGroupId && !/^[1-9]\d*$/.test(existingGroupId)) return seedRefuse("invalid_scope", input.dryRun);
  const createGroup = existingGroupId === "";

  const customer = cid(client);
  const adGroupResource = createGroup
    ? `customers/${customer}/adGroups/-1`
    : `customers/${customer}/adGroups/${existingGroupId}`;

  const operations: unknown[] = [];
  if (createGroup) {
    if (!copyReady(client)) return seedRefuse("invalid_scope", input.dryRun, "Missing ad copy.");
    const headlines = rsaHeadlineAssets([
      client.promotion.brand_headline,
      ...client.promotion.headline_pool,
    ]);
    if (headlines.length < 3) {
      return {
        ok: false,
        applied: false,
        dryRun: input.dryRun,
        seeded: [],
        skipped,
        createdAdGroup: false,
        error:
          "need 3 unique RSA headlines (brand_headline + headline_pool)",
      };
    }
    operations.push(
      {
        adGroupOperation: {
          create: {
            resourceName: adGroupResource,
            name: DISCOVERY_AD_GROUP,
            campaign: `customers/${customer}/campaigns/${testing}`,
            status: "ENABLED",
            type: "SEARCH_STANDARD",
          },
        },
      },
      {
        adGroupAdOperation: {
          create: {
            adGroup: adGroupResource,
            status: "ENABLED",
            ad: {
              finalUrls: [client.promotion.landing_page_url],
              responsiveSearchAd: {
                headlines,
                descriptions: descriptions(client),
              },
            },
          },
        },
      },
    );
  }

  for (const term of toCreate) {
    operations.push({
      adGroupCriterionOperation: {
        create: {
          adGroup: adGroupResource,
          status: "ENABLED",
          keyword: { text: term, matchType: client.seed.match_type },
        },
      },
    });
  }

  ads.prepare(operations);
  return {
    ok: true,
    applied: false,
    dryRun: input.dryRun,
    seeded: toCreate,
    skipped,
    adGroupId: existingGroupId || undefined,
    createdAdGroup: createGroup,
  };
}
