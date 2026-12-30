// Offline: node --test. The Worker's side is in ../worker/worker.test.js.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Budget, timing } from "./index.js";
import { available, close, exec, open, read, relay, write } from "./sandbox.js";

const real = globalThis.fetch;
let calls, answer;
beforeEach(() => {
  timing.second = 0;
  calls = [];
  process.env.SANDBOX_URL = "http://sandbox.internal";
  process.env.CLOUDFLARE_ACCOUNT_ID = "acc";
  delete process.env.CLOUDFLARE_API_TOKEN;
  globalThis.fetch = async (url, o = {}) => { calls.push({ url: String(url), ...o }); return answer(String(url), o); };
});
afterEach(() => { globalThis.fetch = real; });

test("sandbox calls name the sandbox, and one that is gone says so", async () => {
  answer = (url) => (url.endsWith("/open") ? Response.json({ fresh: true }) : url.endsWith("/exec") ? Response.json({ exit: 0, stdout: "hi", stderr: "" }) : url.includes("/file") ? new Response("no such file", { status: 404 }) : new Response(null, { status: 204 }));
  assert.deepEqual(await open("run-1", { minutes: 5 }), { fresh: true });
  assert.equal((await exec("run-1", "echo hi")).stdout, "hi");
  assert.equal(await read("run-1", "/a b"), null);
  await close("run-1");
  assert.deepEqual(calls.map((c) => c.url.slice(23)), ["/run-1/open", "/run-1/exec", "/run-1/file?path=%2Fa%20b", "/run-1/close"]);
  answer = () => new Response("this sandbox is not running", { status: 410 });
  await assert.rejects(write("run-1", "/a", "x"), (e) => e.code === "GONE");
  await assert.rejects(exec("Run 1", "x"), /not a sandbox name/);
  delete process.env.SANDBOX_URL;
  assert.equal(available(), false);
  await assert.rejects(open("run-1"), /Cloudflare/);
});

const sse = (...events) => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

test("relay passes a stream on unchanged and books what it cost", async () => {
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 1000, cache_read_input_tokens: 10_000, output_tokens: 1 } } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "é" } },
    { type: "message_delta", usage: { output_tokens: 500 } },
  ];
  answer = () => sse(...events);
  const budget = new Budget(1), seen = [];
  const r = await relay({ api: "messages", body: JSON.stringify({ model: "claude-sonnet-5-6", stream: true }), headers: { "anthropic-version": "2023-06-01", "x-api-key": "none" } }, { budget, onCost: (...a) => seen.push(a) });
  assert.equal(await r.text(), await sse(...events).text());
  assert.equal(calls[0].url, "https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/messages");
  assert.deepEqual(Object.keys(calls[0].headers).sort(), ["anthropic-version", "cf-aig-gateway-id", "content-type"]);
  assert.deepEqual(JSON.parse(calls[0].body), { model: "anthropic/claude-sonnet-5.6", stream: true });
  assert.equal(seen[0][1], "anthropic/claude-sonnet-5.6");
  assert.ok(Math.abs(budget.usd - (2000 * 2 + 500 * 10) / 1e6) < 1e-9);
});

test("relay counts cached input of the Responses API once", async () => {
  answer = () => sse({ type: "response.completed", response: { usage: { input_tokens: 10_000, input_tokens_details: { cached_tokens: 9000 }, output_tokens: 100 } } });
  const budget = new Budget(1);
  await (await relay({ api: "responses", body: '{"model":"gpt-6.2-sol"}' }, { budget })).text();
  assert.equal(calls[0].url, "https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/responses");
  assert.ok(Math.abs(budget.usd - (1900 * 2 + 100 * 10) / 1e6) < 1e-9);
});

test("relay refuses past the budget, passes errors on, and books an answer the agent stopped reading", async () => {
  const full = new Budget(0.01);
  full.usd = 0.01;
  answer = () => { throw new Error("must not be sent"); };
  assert.equal((await relay({ api: "messages", body: '{"model":"m"}' }, { budget: full })).status, 403);
  assert.equal((await relay({ api: "messages", body: "nope" })).status, 400);
  answer = () => new Response('{"error":{}}', { status: 429, headers: { "retry-after": "3" } });
  const limited = await relay({ api: "messages", body: '{"model":"m"}' });
  assert.deepEqual([limited.status, limited.headers.get("retry-after")], [429, "3"]);
  answer = () => sse({ type: "message_start", message: { usage: { input_tokens: 100_000 } } }, { type: "x" });
  const budget = new Budget(1);
  const reader = (await relay({ api: "messages", body: '{"model":"claude-haiku-5-5-20261001"}' }, { budget })).body.getReader();
  await reader.read();
  await reader.cancel();
  assert.ok(budget.usd >= 0.01 && budget.usd < 0.011);
});
