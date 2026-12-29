// Offline: node --test. Every request goes to a fake fetch.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { CallError, llm, run, timing } from "./index.js";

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
