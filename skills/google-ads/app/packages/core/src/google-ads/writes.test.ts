import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sampleClient } from "./test/fixtures";
import type { Draft } from "./writes";
import { parseBlockedTerms } from "./brand-guard";
import {
  RSA_MAX_HEADLINES,
  promoteSearchTerm,
  rsaHeadlineAssets,
} from "./writes";

function rsaHeadlineTexts(operations: unknown[]): string[] {
  const texts: string[] = [];
  for (const op of operations) {
    if (!op || typeof op !== "object") continue;
    if (!("adGroupAdOperation" in op)) continue;
    const adOp = op.adGroupAdOperation;
    if (!adOp || typeof adOp !== "object" || !("create" in adOp)) continue;
    const created = adOp.create;
    if (!created || typeof created !== "object" || !("ad" in created)) continue;
    const ad = created.ad;
    if (!ad || typeof ad !== "object" || !("responsiveSearchAd" in ad)) continue;
    const rsa = ad.responsiveSearchAd;
    if (!rsa || typeof rsa !== "object" || !("headlines" in rsa)) continue;
    const headlines = rsa.headlines;
    if (!Array.isArray(headlines)) continue;
    for (const row of headlines) {
      if (!row || typeof row !== "object" || !("text" in row)) continue;
      if (typeof row.text === "string") texts.push(row.text);
    }
  }
  return texts;
}

function draft(term: string, onPrepare: (ops: unknown[]) => void): Draft {
  return {
    keywords: { positives: [], negatives: [] }, groups: [], budgets: [], prepare: onPrepare,
    terms: async (_, requested) => requested === term ? {
      spend: 50, clicks: 10, impressions: 100, conversions: 2, cpa: 25 } : undefined,
  };
}

describe("rsaHeadlineAssets", () => {
  it("dedupes, pins the first, and caps at the Ads RSA limit", () => {
    const pool = Array.from({ length: 20 }, (_, index) => `Headline ${index + 1}`);
    const headlines = rsaHeadlineAssets(["Brand", "Brand", ...pool]);
    assert.equal(headlines.length, RSA_MAX_HEADLINES);
    assert.equal(headlines[0]?.pinnedField, "HEADLINE_1");
    assert.equal(headlines[0]?.text, "Brand");
    assert.equal(new Set(headlines.map((row) => row.text.toLowerCase())).size, 15);
  });
});

describe("promoteSearchTerm brand guard", () => {
  it("refuses a competitor brand before mutate", async () => {
    let mutated = 0;
    const ads = draft("mocka image to video", (ops) => { mutated += 1; });
    const result = await promoteSearchTerm(ads, sampleClient(), {
      term: "mocka image to video",
      dryRun: true,
      loadBlocked: async () => [],
      judge: async () => ({
        kind: "competitor_brand",
        confidence: 0.95,
        reason: "Mocka is a competitor",
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.blocked, "competitor_brand");
    assert.equal(result.applied, false);
    assert.equal(mutated, 0);
  });

  it("safe_copy prepares a change without putting the competitor term in headlines", async () => {
    let operations: unknown[] = [];
    const ads = draft("fixture gen", (ops) => { operations = ops; });
    const client = sampleClient({
      promotion: {
        ...sampleClient().promotion,
        competitor_policy: "safe_copy",
      },
    });
    const result = await promoteSearchTerm(ads, client, {
      term: "fixture gen",
      dryRun: true,
      loadBlocked: async () => [],
      judge: async () => ({
        kind: "competitor_brand",
        confidence: 0.9,
        reason: "Fixture",
      }),
    });
    assert.equal(result.ok, true);
    const headlines = rsaHeadlineTexts(operations);
    assert.ok(headlines.length >= 3);
    assert.equal(
      headlines.some((text) => text.toLowerCase().includes("fixture")),
      false,
    );
    assert.equal(headlines[0], "Sample");
  });

  it("pins a generic term as headline 1", async () => {
    let operations: unknown[] = [];
    const ads = draft("ai analytics dashboard", (ops) => { operations = ops; });
    const result = await promoteSearchTerm(ads, sampleClient(), {
      term: "ai analytics dashboard",
      dryRun: true,
      loadBlocked: async () => [],
      judge: async () => ({
        kind: "generic",
        confidence: 0.9,
        reason: "category",
      }),
    });
    assert.equal(result.ok, true);
    const headlines = rsaHeadlineTexts(operations);
    assert.equal(headlines[0], "ai analytics dashboard");
  });

  it("omits a low-confidence generic term from headlines but still prepares a change", async () => {
    let operations: unknown[] = [];
    const ads = draft("maybe a brand maybe not", (ops) => { operations = ops; });
    const result = await promoteSearchTerm(ads, sampleClient(), {
      term: "maybe a brand maybe not",
      dryRun: true,
      loadBlocked: async () => [],
      judge: async () => ({
        kind: "generic",
        confidence: 0.3,
        reason: "unsure",
      }),
    });
    assert.equal(result.ok, true);
    const headlines = rsaHeadlineTexts(operations);
    assert.equal(headlines[0], "Sample");
    assert.equal(
      headlines.some((text) => text.toLowerCase().includes("maybe")),
      false,
    );
  });

  it("refuses when blocked_terms memory cannot be read", async () => {
    let mutated = 0;
    const ads = draft("ai analytics dashboard", (ops) => { mutated += 1; });
    const result = await promoteSearchTerm(ads, sampleClient(), {
      term: "ai analytics dashboard",
      dryRun: true,
      loadBlocked: async () => {
        throw new Error("memory down");
      },
      judge: async () => ({
        kind: "generic",
        confidence: 0.9,
        reason: "category",
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.blocked, "blocked_terms_unreadable");
    assert.equal(mutated, 0);
  });

  it("refuses when blocked_terms JSON is structurally invalid", async () => {
    const ads = draft("ai analytics dashboard", (ops) => { assert.fail("Unexpected change"); });
    const result = await promoteSearchTerm(ads, sampleClient(), {
      term: "ai analytics dashboard",
      dryRun: true,
      loadBlocked: async () => parseBlockedTerms('{"blocked":["fixture"]}'),
      judge: async () => ({
        kind: "generic",
        confidence: 0.9,
        reason: "category",
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.blocked, "blocked_terms_invalid");
  });
});

it("keeps long search terms out of headlines and never clips ad copy", async () => {
  const term = "a long search term with several words";
  const client = sampleClient();
  client.promotion.descriptions.push("another description");
  client.promotion.descriptions.unshift("word ".repeat(17) + "unfinished");
  client.promotion.headline_pool.push("some headline words " + "unfinished".repeat(2));
  let ops: any[] = [];
  const result = await promoteSearchTerm(draft(term, (rows) => { ops = rows; }), client, {
    term, dryRun: true, loadBlocked: async () => [], judge: async () => ({ kind: "generic", confidence: 1, reason: "" }),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(rsaHeadlineTexts(ops), ["Sample", "Heading one", "Heading two"]);
  const ad = ops.find((row) => row.adGroupAdOperation).adGroupAdOperation.create.ad.responsiveSearchAd;
  assert.deepEqual(ad.descriptions.map((d: any) => d.text), ["Description one", "Description two"]);
});
