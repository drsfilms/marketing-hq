import assert from "node:assert/strict";
import { test } from "node:test";
import type { Migration } from "kysely/migration";
import { Budget, priceOf, timing } from "@app/client";
import { classifyTerms, complete } from "./model";
import { sampleClient } from "./test/fixtures";
import { clientConfigSchema, words } from "./types";
import { addNegative, rebalanceBudgets, type Draft } from "./writes";
import { keywords } from "./keywords";
import { createPool } from "../db/index";

timing.second = 0;
process.env.CLOUDFLARE_ACCOUNT_ID = "test";
const s = sampleClient();
test("only priced models can be saved", () => {
  for (const model of [...s.models, "openai/gpt-6.2-sol"]) clientConfigSchema.parse({ ...s, models: [model] });
  assert.throws(() => clientConfigSchema.parse({ ...s, models: ["openai/unknown"] }));
});

test("intent accepts fenced JSON and checks batches of 25", async () => {
  const sizes: number[] = [];
  globalThis.fetch = async (_, init) => {
    const { terms } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    sizes.push(terms.length);
    const verdicts = terms.map((term: string) => ({ term, off_intent: true, confidence: 1, reason: "unrelated" }));
    const content = "```json\n" + JSON.stringify({ verdicts }) + "\n```";
    return Response.json({ choices: [{ message: { content } }] });
  };
  const rows = await classifyTerms(s, Array.from({ length: 52 }, (_, n) => String(n)), new Budget(1));
  assert.deepEqual(sizes, [25, 25, 2]);
  assert.equal(rows?.filter((r) => r.offIntent).length, 52);
});

const estimate = (model: string) => priceOf(model, {
  prompt_tokens: JSON.stringify({ messages: [], max_tokens: 4096, model }).length / 3, completion_tokens: 4096,
});
test("a 100 KB review can still get an answer after spending $0.35", async () => {
  const budget = new Budget(1);
  budget.usd = 0.35;
  const messages = [{ role: "user", content: "a".repeat(90_000) + "婚礼".repeat(2000) }];
  let request = "";
  globalThis.fetch = async (_, init) => {
    request = String(init?.body);
    return Response.json({ choices: [{ message: { content: "report" } }] });
  };
  const { message, model } = await complete(s, budget, messages);
  assert.equal(message.content, "report");
  assert.equal(budget.usd, 0.35 + priceOf(model, { prompt_tokens: request.length / 3, completion_tokens: 4096 }));
});

test("the app never sends an unpriced model from older settings", async () => {
  let count = 0;
  globalThis.fetch = async () => { count++; return Response.json({}); };
  await assert.rejects(complete({ ...s, models: ["openai/unknown"] }, new Budget(1), []), /known price/);
  assert.equal(count, 0);
});

test("only the backup answer without usage needs an estimate", async () => {
  const budget = new Budget(1);
  const tried: string[] = [];
  globalThis.fetch = async (_, init) => {
    tried.push(JSON.parse(String(init?.body)).model);
    return tried.length === 1 ? Response.json({}, { status: 400 }) : Response.json({ choices: [{ message: { content: "ok" } }] });
  };
  await complete(s, budget, []);
  assert.deepEqual(tried, s.models.slice(0, 2));
  assert.equal(budget.usd, estimate(tried[1]));
});
test("an unreadable answer with usage keeps the reported cost", async () => {
  const budget = new Budget(1);
  globalThis.fetch = async () => Response.json({ choices: [], usage: { prompt_tokens: 1 } });
  await assert.rejects(complete({ ...s, models: [s.models[0]] }, budget, []));
  assert.equal(budget.usd, priceOf(s.models[0], { prompt_tokens: 1 }));
});
test("a lost answer costs exactly what the client reports on the error", async () => {
  const budget = new Budget(1);
  let count = 0;
  globalThis.fetch = async () => {
    if (++count === 1) throw new Error("Lost response");
    return Response.json({}, { status: 400 });
  };
  await assert.rejects(complete({ ...s, models: [s.models[0]] }, budget, []), (error: Error & { usd: number }) => {
    assert.ok(error.usd > 0);
    assert.equal(budget.usd, error.usd);
    return true;
  });
  assert.equal(count, 2);
});
test("a request that never reached the gateway costs nothing", async () => {
  const budget = new Budget(1);
  globalThis.fetch = async () => { throw new Error("Offline", { cause: { code: "ENOTFOUND" } }); };
  await assert.rejects(complete({ ...s, models: [s.models[0]] }, budget, []), /unreachable/);
  assert.equal(budget.usd, 0);
});
test("the first model needs room for all three attempts", async () => {
  const budget = new Budget(estimate(s.models[0]) * 2.9);
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ choices: [{ message: { content: "ok" } }] }); };
  await assert.rejects(complete(s, budget, []), /spending limit/);
  assert.equal(calls, 0);
  assert.equal(budget.usd, 0);
});

test("a pricier backup also needs room for three attempts", async () => {
  const budget = new Budget(estimate(s.models[0]) * 3);
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({}, { status: 400 }); };
  await assert.rejects(complete({ ...s, models: [s.models[0], s.models[2]] }, budget, []), /spending limit/);
  assert.equal(calls, 1);
});

test("the client charges lost requests before the app checks the next model's budget", async () => {
  const budget = new Budget(0.13);
  const tried: string[] = [];
  globalThis.fetch = async (_, init) => {
    tried.push(JSON.parse(String(init?.body)).model);
    throw new Error("Lost response");
  };
  await assert.rejects(complete(s, budget, []), /spending limit/);
  assert.deepEqual(tried, Array(3).fill(s.models[0]));
  assert.ok(budget.usd > 0 && !budget.fits(estimate(s.models[1])));
});

test("idle database errors are logged", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const pool = createPool("postgresql://example.test/unused");
  pool.emit("error", new Error("idle"));
  assert.equal(log.mock.callCount(), 1);
  await pool.end();
});

const draft: Draft = { keywords: keywords([], [], []), groups: [], terms: async () => undefined, prepare() {},
  budgets: [100, 300, 50].map((daily, i) => ({ campaignId: String(i + 1), daily, resourceName: String(i + 1) })) };
for (const campaign of ["testing", "winners"] as const) {
  test(campaign + " negatives respect enabled keywords and whole words", async () => {
    const campaignId = campaign === "testing" ? "1" : "2";
    const group = { id: "10", name: "group", campaignId, campaignName: campaign, status: "ENABLED",
      type: "SEARCH", cpcBid: null, targetCpa: null, targetRoas: null };
    const ads = { ...draft, groups: [group], keywords: keywords([{
      campaignId, campaignName: campaign, adGroupId: group.id, adGroupName: group.name, adGroupStatus: group.status,
      text: "first-keyword", status: "ENABLED", criterionId: "1", matchType: "EXACT", negative: false,
      qualityScore: null, cpcBid: null, resourceName: "keyword",
    }], [], []) };
    const negative = async (term: string, matchType: "EXACT" | "PHRASE" = "EXACT") =>
      (await addNegative(ads, s, { campaign, scope: campaign === "testing" ? "campaign" : "ad_group", adGroupId: "10", term, matchType, dryRun: true })).blocked;
    assert.equal(await negative("first keyword"), "blocks_target_keyword");
    assert.equal(await negative("first"), undefined);
    if (campaign === "testing") {
      assert.equal(await negative("keyword", "PHRASE"), "blocks_target_keyword");
      assert.equal(await negative("word", "PHRASE"), undefined);
      assert.equal(await negative("first keyword more", "PHRASE"), undefined);
    }
    ads.keywords.positives[0].status = "PAUSED";
    assert.equal(await negative("first-keyword"), undefined);
  });
}
test("only pure cuts can exceed the cap", async () => {
  const client = sampleClient({ budget: { ...s.budget, max_total_daily_budget: 425 } });
  const run = (winnersDaily: number) => rebalanceBudgets(draft, client, { testingDaily: 95, winnersDaily, dryRun: true });
  assert.equal((await run(300)).ok, true);
  assert.equal((await run(301)).blocked, "budget_cap");
});

test("changing Testing on the page clears the saved group in the patch", async () => {
  const { editSetting } = await import("../../../dashboard/app/edits");
  const previous = { "seed.testing_ad_group_id": "10" };
  assert.deepEqual(editSetting(previous, "campaigns.testing_campaign_id", "2"),
    { "campaigns.testing_campaign_id": "2", "seed.testing_ad_group_id": "" });
  assert.equal(editSetting(previous, "campaigns.winners_campaign_id", "2")["seed.testing_ad_group_id"], "10");
});

test("emoji selectors do not create words", () => {
  assert.equal(words("❤️ shoes"), "shoes");
  assert.equal(words("a\uFE00b\uFE0Ec\u20E3"), "abc");
});

test("upgrading keeps old notes and normalizes saved search terms", async () => {
  const { openPglite } = await import("../db/pglite");
  const { sql } = await import("kysely");
  const schema: Migration = await import("../migrations/0001_google_ads");
  const upgrade: Migration = await import("../migrations/0002_decisions");
  const old = await openPglite("memory");
  try {
    await schema.up(old);
    await sql`update google_ads_settings set data = '{"client_key":"old","display_name":"saved"}'`.execute(old);
    await old.insertInto("google_ads_memory").values({ client_key: "old", key: "blocked_terms", value: '["example"]' }).execute();
    await upgrade.up(old);
    await old.insertInto("google_ads_daily").values({
      source: "test", day: "2026-01-01", key: "term", report: "searchTermDays",
      data: sql`jsonb_build_object('searchTerm', ${"U\u0308ber-Schuhe 婚礼"}::text)`,
    }).execute();
    const terms: Migration = await import("../migrations/0003_terms_and_actions");
    await terms.up(old);
    const row = await old.selectFrom("google_ads_daily").select("data").executeTakeFirstOrThrow();
    assert.equal((row.data as { words: string }).words, "über schuhe 婚礼");
    await sql`update google_ads_daily set data = ${JSON.stringify({ searchTerm: "❤️ 1️⃣ shoes", words: "\uFE0F 1\uFE0F\u20E3 shoes" })}::jsonb`.execute(old);
    const emoji: Migration = await import("../migrations/0004_emoji");
    await emoji.up(old);
    const saved = await old.selectFrom("google_ads_daily").select("data").executeTakeFirstOrThrow();
    assert.deepEqual(saved.data, { searchTerm: "❤️ 1️⃣ shoes", words: "1 shoes" });
    assert.deepEqual((await old.selectFrom("google_ads_settings").select("data").executeTakeFirstOrThrow()).data, { display_name: "saved" });
    const note = await old.selectFrom("google_ads_memory").select("value").where("client_key", "=", "default").executeTakeFirstOrThrow();
    assert.equal(note.value, '["example"]');
  } finally {
    await old.destroy();
  }
});

test("a cut within the opening step cannot exceed the live step on either side", async () => {
  const start = { testingDaily: 100, winnersDaily: 300 };
  for (const index of [0, 1]) {
    const budgets = draft.budgets.map((b, i) => i === index ? { ...b, daily: b.daily * 2 } : b);
    const result = await rebalanceBudgets({ ...draft, budgets }, s, { testingDaily: 90, winnersDaily: 270, start, dryRun: true });
    assert.equal(result.blocked, "budget_step");
  }
});

test("exact undo has no step limit even when the limit has since changed", async () => {
  const restore = { testingDaily: 105, winnersDaily: 300 };
  const client = sampleClient({ budget: { ...s.budget, max_daily_shift_pct: 0 } });
  assert.equal((await rebalanceBudgets(draft, client, { ...restore, restore, dryRun: true })).ok, true);
});

test("a restore can only request the exact previous amounts", async () => {
  const restore = { testingDaily: 100, winnersDaily: 300 };
  const result = await rebalanceBudgets(draft, s, { ...restore, testingDaily: 101, restore, dryRun: true });
  assert.equal(result.blocked, "invalid_scope");
});
