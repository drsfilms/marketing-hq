// Offline: node --test. Every request goes to a fake fetch.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { ask, Budget, CallError, discover, FAST, forgetHealth, inspect, llm, lookup, nothing, run, runFirst, timing, WATCH, watch } from "./index.js";

timing.second = 0;
let calls, answers;
beforeEach(() => {
  calls = [];
  answers = [];
  delete process.env.MONID_API_KEY;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) });
    const a = answers.shift();
    if (!a) throw new Error("unexpected request");
    if (a instanceof Error) throw a;
    return new Response(typeof a[1] === "string" ? a[1] : JSON.stringify(a[1]), { status: a[0], headers: a[2] });
  };
});
const done = (extra) => ({ runId: "r1", status: "COMPLETED", output: { ok: 1 }, cost: { value: 0.01 }, ...extra });

test("sends the limit, polls a slow run, returns output and real cost", async () => {
  answers = [[202, { runId: "r1", status: "READY" }], [200, { runId: "r1", status: "RUNNING" }], [200, done()]];
  assert.deepEqual(await run("p", "/e", { body: { a: 1 }, query: { q: 2 }, maxCost: 0.05, key: "k" }), { output: { ok: 1 }, usd: 0.01, runId: "r1" });
  assert.deepEqual(calls[0].body, { provider: "p", endpoint: "/e", input: { body: { a: 1 }, queryParams: { q: 2 } }, maxCost: 0.05 });
  assert.equal(calls[1].url, "https://api.monid.ai/v1/runs/r1");
  assert.equal(calls[0].headers.authorization, undefined); // the Worker adds it
});

test("the catalog is searched and read without a run", async () => {
  answers = [[200, { results: [{ provider: "p", endpoint: "/e" }] }], [200, { provider: "p", endpoint: "/e", input: {} }]];
  assert.equal((await discover("search")).length, 1);
  assert.equal((await inspect("p", "/e")).endpoint, "/e");
  assert.deepEqual(calls.map((c) => c.url.split("/").pop()), ["discover", "inspect"]);
});

test("no limit, no call", async () => {
  await assert.rejects(run("p", "/e", {}), /maxCost is required/);
  assert.equal(calls.length, 0);
});

test("a network error, a 429 and a 5xx are retried with the same idempotency key", async () => {
  answers = [new Error("reset"), [429, {}, { "retry-after": "1" }], [503, "oops"], [200, done()]];
  await run("p", "/e", { maxCost: 0, key: "k" });
  assert.equal(new Set(calls.map((c) => c.headers["idempotency-key"])).size, 1);
  assert.equal(calls.length, 4);
});

test("the same key replays, a new attempt after a failed run does not", async () => {
  answers = [[200, { runId: "r1", status: "FAILED", reason: "boom", cost: { value: 0 } }], [200, done({ runId: "r2" })]];
  assert.equal((await run("p", "/e", { maxCost: 0, key: "k", attempts: 2 })).runId, "r2");
  const [a, b] = calls.map((c) => c.headers["idempotency-key"]);
  assert.notEqual(a, b);
  answers = [[200, done()]];
  await run("p", "/e", { maxCost: 0, key: "k" });
  assert.equal(calls[2].headers["idempotency-key"], a);
});

test("a replayed run comes back without its output, so it is fetched", async () => {
  answers = [[202, { runId: "r1", status: "COMPLETED", outcome: "SUCCEEDED" }], [200, done()]];
  assert.deepEqual(await run("p", "/e", { maxCost: 0, key: "k" }), { output: { ok: 1 }, usd: 0.01, runId: "r1" });
  assert.equal(calls[1].url, "https://api.monid.ai/v1/runs/r1");
});

test("a provider 404 is told apart from a Monid 404, whatever the HTTP status", async () => {
  answers = [[404, done({ output: null, providerResponse: { httpStatus: 404, error: "no match" } })]];
  await assert.rejects(run("p", "/e", { maxCost: 0, attempts: 3 }), (e) => e instanceof CallError && e.providerStatus === 404 && !e.retry && e.usd === 0.01);
  answers = [[404, { errorCode: "ENDPOINT_NOT_FOUND", message: "no such endpoint" }]];
  await assert.rejects(run("p", "/e", { maxCost: 0, attempts: 3 }), (e) => e.providerStatus === undefined && e.code === "ENDPOINT_NOT_FOUND");
  assert.equal(calls.length, 2);
});

test("too expensive, no money and no key are not retried", async () => {
  for (const [status, code] of [[400, "MAX_COST_EXCEEDED"], [402, "INSUFFICIENT_BALANCE"], [401, "UNAUTHORIZED"]]) {
    answers = [[status, { errorCode: code, message: "no" }]];
    await assert.rejects(run("p", "/e", { maxCost: 0, attempts: 3 }), (e) => e.code === code && !e.retry);
  }
  assert.equal(calls.length, 3);
});

test("the key is used when set and never shown in an error", async () => {
  process.env.MONID_API_KEY = "secret-key";
  answers = [[401, { message: "bad" }]];
  await assert.rejects(run("p", "/e", { maxCost: 0 }), (e) => !JSON.stringify([e.message, e]).includes("secret-key"));
  assert.equal(calls[0].headers.authorization, "Bearer secret-key");
});

test("llm goes to the account's AI Gateway", async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = "acc";
  delete process.env.CLOUDFLARE_API_TOKEN;
  answers = [[200, { choices: [{ message: { content: "hi" } }] }]];
  const r = await llm({ model: "anthropic/claude-sonnet-5.6", max_tokens: 10, messages: [] });
  assert.equal(r.choices[0].message.content, "hi");
  assert.equal(calls[0].url, "https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/chat/completions");
  assert.equal(calls[0].headers["cf-aig-gateway-id"], "default");
  answers = [[400, { errors: [{ message: "bad model" }] }]];
  await assert.rejects(llm({}), /bad model/);
});

const routes = [
  { provider: "cheap", endpoint: "/a", maxCost: 0.01, pick: (o) => { if (!o.ok) throw new Error("no ok"); return o.ok; } },
  { provider: "backup", endpoint: "/b", maxCost: 0.05, pick: (o) => o.ok },
];
const asked = () => calls.map((c) => c.body.provider);
const down = () => [200, done({ providerResponse: { httpStatus: 503, error: "down" }, cost: { value: 0 } })];

test("runFirst stays with the cheap endpoint when it works", async () => {
  forgetHealth();
  answers = [[200, done()]];
  const r = await runFirst(routes);
  assert.equal(r.output, 1);
  assert.equal(r.route.provider, "cheap");
  assert.deepEqual(asked(), ["cheap"]);
});

test("runFirst moves on when an endpoint is down, gone, dearer or answers nonsense", async () => {
  const bad = [
    down(),
    [404, { errorCode: "ENDPOINT_NOT_FOUND", message: "gone" }],
    [400, { errorCode: "MAX_COST_EXCEEDED", message: "dearer" }],
    [200, done({ output: { other: 1 } })],
  ];
  for (const first of bad) {
    forgetHealth();
    calls.length = 0;
    answers = [first, [200, done({ cost: { value: 0.03 } })]];
    const budget = new Budget(1);
    const r = await runFirst(routes, { budget });
    assert.deepEqual(asked(), ["cheap", "backup"]);
    assert.equal(r.usd, budget.usd);
    assert.equal(budget.held, 0);
  }
});

test("runFirst does not ask a dearer endpoint after a confirmed miss, an empty wallet or past the budget", async () => {
  forgetHealth();
  answers = [[404, done({ output: null, providerResponse: { httpStatus: 404 } })]];
  await assert.rejects(runFirst(routes), (e) => e.providerStatus === 404);
  answers = [[402, { errorCode: "INSUFFICIENT_BALANCE", message: "empty" }]];
  await assert.rejects(runFirst(routes), (e) => e.fatal && e.code === "INSUFFICIENT_BALANCE");
  answers = [down()];
  await assert.rejects(runFirst(routes, { budget: new Budget(0.02) }), /down/);
  await assert.rejects(runFirst(routes, { budget: new Budget(0.001) }), (e) => e.code === "BUDGET");
  assert.deepEqual(asked(), ["cheap", "cheap", "cheap"]);
});

test("runFirst asks a dead endpoint last after three failures", async () => {
  forgetHealth();
  for (let i = 0; i < 3; i++) { answers = [down(), [200, done()]]; await runFirst(routes); }
  calls.length = 0;
  answers = [[200, done()]];
  assert.equal((await runFirst(routes)).route.provider, "backup");
  assert.deepEqual(asked(), ["backup"]);
});

test("a call that never came back counts in full, and calls side by side share one budget", async () => {
  forgetHealth();
  const budget = new Budget(0.061);
  answers = Array.from({ length: 5 }, () => new Error("reset")).concat([[200, done({ cost: { value: 0.03 } })]]);
  await runFirst(routes, { budget });
  assert.ok(Math.abs(budget.usd - 0.04) < 1e-9);
  budget.held = 0.02;
  await assert.rejects(runFirst(routes, { budget }), (e) => e.code === "BUDGET");
});

test("llm asks the next model, names the token limit the way it wants, and adds up the cost", async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = "acc";
  answers = [[400, { errors: [{ message: "model not found" }] }], [200, { choices: [], usage: { prompt_tokens: 1e6, completion_tokens: 1e6 } }]];
  const budget = new Budget(1);
  const r = await llm({ model: FAST, max_tokens: 50 }, { budget });
  assert.deepEqual(calls.map((c) => [c.body.model, c.body.max_tokens, c.body.max_completion_tokens]), [[FAST[0], 50, undefined], ["openai/gpt-6-luna", undefined, 50]]);
  assert.ok(Math.abs(r.usd - 0.6) < 1e-9 && r.model === "openai/gpt-6-luna");
  assert.equal(budget.usd, r.usd);
  budget.usd = 1;
  await assert.rejects(llm({ model: FAST }, { budget }), (e) => e.code === "BUDGET");
  assert.equal(calls.length, 2);
});

test("a model that never answers counts with the most it can have cost", async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = "acc";
  const timedOut = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const refused = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  const good = [200, { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1e6 } }];
  const messages = [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(3e6)}` } }] }];
  answers = [timedOut(), refused(), good];
  let budget = new Budget(1);
  const r = await llm({ model: FAST, max_tokens: 1e6, messages }, { budget });
  assert.ok(r.usd > 0.6 && r.usd < 0.601, `one lost answer of a million tokens, and the real one: ${r.usd}`);
  assert.equal(budget.usd, r.usd);
  answers = [timedOut(), timedOut(), timedOut()];
  budget = new Budget(1);
  await assert.rejects(ask({ prompt: "p", model: FAST[0], maxTokens: 1e5, budget }), (e) => e.code === "UNREACHABLE" && e.usd > 0.15 && e.usd < 0.151 && Math.abs(budget.usd - e.usd) < 1e-12);
});

test("ask reads JSON out of prose, and asks once more when there is none", async () => {
  const say = (content, finish_reason = "stop") => [200, { choices: [{ message: { content }, finish_reason }], usage: { prompt_tokens: 1e6 } }];
  answers = [say("sorry"), say('Sure [see below]:\n```json\n{"a": [1]}\n```')];
  const r = await ask({ system: "s", prompt: "p", json: true });
  assert.deepEqual(r.data, { a: [1] });
  assert.ok(Math.abs(r.usd - 0.2) < 1e-9);
  answers = [say("cut", "length")];
  await assert.rejects(ask({ prompt: "p" }), (e) => /tokens/.test(e.message) && e.usd > 0);
});

test("watch sends a video the way Gemini takes it, reads its answer and its price", async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = "acc";
  const says = (text, finishReason = "STOP") => [200, { candidates: [{ content: { parts: [{ text: "hm", thought: true }, { text }] }, finishReason }], usageMetadata: { promptTokenCount: 1e6, candidatesTokenCount: 5e5, thoughtsTokenCount: 5e5 } }];
  answers = [[400, { errors: [{ message: "no" }] }], says('{"a":1}')];
  const budget = new Budget(20);
  const r = await watch({ prompt: "p", json: true, budget, media: [{ data: Buffer.from("v"), type: "video/mp4" }, { youtube: "https://youtu.be/x" }] });
  assert.deepEqual(r.data, { a: 1 });
  assert.equal(r.model, WATCH[1]);
  assert.ok(Math.abs(r.usd - 10.5) < 1e-9 && budget.usd === r.usd);
  assert.match(calls[0].url, /accounts\/acc\/ai\/run$/);
  const { parts } = calls[0].body.input.contents[0];
  assert.deepEqual(parts[0], { inlineData: { mimeType: "video/mp4", data: "dg==" } });
  assert.equal(parts[1].fileData.fileUri, "https://youtu.be/x");
  assert.equal(parts[1].videoMetadata.endOffset, "180s");
  assert.equal(parts[2].text, "p");
  answers = [says("cut", "MAX_TOKENS")];
  await assert.rejects(watch({ prompt: "p", media: [] }), (e) => /tokens/.test(e.message) && e.usd > 0);
});

test("lookup gives a miss back as null", async () => {
  forgetHealth();
  answers = [[404, done({ output: null, providerResponse: { httpStatus: 404 } })]];
  assert.equal((await lookup(routes)).output, null);
});

test("a miss of a weakMiss route is checked with the next one", async () => {
  forgetHealth();
  const miss = () => [404, done({ output: null, providerResponse: { httpStatus: 404 } })];
  const weak = [{ ...routes[0], weakMiss: true }, routes[1]];
  answers = [miss(), [200, done()]];
  assert.equal((await runFirst(weak)).route.provider, "backup");
  answers = [miss(), miss()];
  await assert.rejects(runFirst(weak), (e) => e.providerStatus === 404);
});

test("an empty list of a weakMiss route goes on to the next one, and what it cost is kept", async () => {
  forgetHealth();
  const weak = [{ ...routes[0], weakMiss: true, pick: () => { throw nothing(); } }, routes[1]];
  answers = [[200, done()], [200, done()]];
  const r = await runFirst(weak);
  assert.equal(r.route.provider, "backup");
  assert.equal(r.usd, 0.02);
});

test("a picture is sent with the type of its bytes", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
  answers = [[200, { choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: {} }]];
  await ask({ prompt: [{ type: "text", text: "p" }, { type: "image_url", image_url: { url: `data:image/jpeg;base64,${png}` } }, { type: "image_url", image_url: { url: "https://a.test/x.jpg" } }] });
  const parts = calls[0].body.messages.at(-1).content;
  assert.equal(parts[1].image_url.url, `data:image/png;base64,${png}`);
  assert.equal(parts[2].image_url.url, "https://a.test/x.jpg");
});
