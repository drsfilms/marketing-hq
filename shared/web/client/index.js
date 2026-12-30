// The one client the web apps use for outside calls: Monid for tools, Cloudflare AI Gateway for LLMs.
// It is the JavaScript twin of shared/monid.py and keeps the same rules. `shared/web/app.mjs` copies it into an
// app as packages/client; edit it here, never in the copy.
//
// Keys: on Cloudflare the shared Worker adds the Authorization header on the way out, so the container holds no
// key. Anywhere else MONID_API_KEY / CLOUDFLARE_API_TOKEN are used when set. A key is never logged.
import { createHash, randomUUID } from "node:crypto";

const MONID = "https://api.monid.ai";
const UA = "marketing-skills/1.0";
const GOING = new Set(["READY", "RUNNING", "STOPPING"]);

/** Milliseconds in one "second" of waiting. Tests set it to 0. */
export const timing = { second: 1000 };
const sleep = (seconds) => new Promise((r) => setTimeout(r, seconds * timing.second));

/**
 * retry           true when the same request may work later
 * providerStatus  the provider's HTTP status, only when the run itself finished (404 = the provider has no match)
 * usd             what the failed run cost
 * fatal           no other endpoint can help: no valid key, no money, or the spending limit is reached
 */
export class CallError extends Error {
  constructor(message, { retry = false, code, runId, providerStatus, usd = 0, fatal = false } = {}) {
    super(message);
    this.name = "CallError";
    Object.assign(this, { retry, code, runId, providerStatus, usd, fatal });
  }
}

const NEVER_SENT = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|CONNECT_TIMEOUT/;

/**
 * One JSON request. Retries network errors, 429 and 5xx, but not past `until` (a Date.now() value). For google.js.
 * `unanswered` is called for each try that was sent and got no answer: the other side may have done the work.
 */
export async function http(url, { method = "POST", body, headers, key, tries = 5, who, hints = {}, until = Infinity, unanswered }) {
  const h = { ...(!(body instanceof URLSearchParams) && { "content-type": "application/json" }), "user-agent": UA, ...headers };
  if (key) h.authorization = `Bearer ${key}`;
  for (let n = 0; ; n++) {
    let wait = Math.min(60, 3 * 2 ** n) + Math.random() * 2;
    const last = n >= tries - 1 || Date.now() + wait * timing.second > until;
    const patience = Math.max(1000, Math.min(330_000, until - Date.now()));
    let res, raw;
    try {
      res = await fetch(url, { method, headers: h, body: body instanceof URLSearchParams ? body : body && JSON.stringify(body), signal: AbortSignal.timeout(patience) });
      raw = await res.text();
    } catch (e) {
      if (!NEVER_SENT.test(e.cause?.code)) unanswered?.();
      if (last) throw new CallError(`${who} unreachable: ${e.cause?.code || e.message}`, { retry: true, code: "UNREACHABLE" });
      await sleep(wait);
      continue;
    }
    let d;
    try { d = JSON.parse(raw); } catch { d = null; }
    // Monid answers a run with the provider's own status, so an answer that holds a run is an answer.
    if (d && (res.ok || d.runId)) return d;
    const code = d?.errorCode;
    const why = d?.message || d?.errors?.[0]?.message || d?.error_description || d?.error?.message || raw.slice(0, 300);
    const retry = res.ok || res.status === 429 || res.status >= 500 || code === "IDEMPOTENCY_KEY_IN_USE";
    if (!retry || last) throw new CallError(`${who} ${res.status} ${code || ""}: ${why}${hints[res.status] || ""}`, { retry, code, fatal: [401, 402, 403].includes(res.status) });
    const after = Number(res.headers.get("retry-after"));
    if (after > 0) wait = after + 1;
    await sleep(wait);
  }
}

const monid = (method, path, body, headers, until) => http(MONID + path, {
  method, body, headers, until, who: "Monid", key: process.env.MONID_API_KEY?.trim(),
  hints: { 401: ". No valid Monid key: set the MONID_API_KEY secret.", 402: ". Top up at https://app.monid.ai/wallet" },
});

/** Search Monid's catalog → [{ provider, endpoint, description, price, … }]. Free. */
export const discover = async (query) => (await monid("POST", "/v1/discover", { query })).results || [];

/** One endpoint's description, price and input schema. Free. */
export const inspect = (provider, endpoint) => monid("POST", "/v1/inspect", { provider, endpoint });

/**
 * Start a Monid run, wait for it, return { output, usd, runId }.
 *
 * maxCost   US dollars, required. Monid refuses the call, and charges nothing, when its own estimate is higher.
 * key       idempotency key. The same key and input replays the first run instead of paying again, so give one that
 *           a restarted job builds again. Left out: a new run every time.
 * attempts  tries when the provider answers 429 / 5xx or the run fails. Each try is a new run with its own key.
 * timeout   seconds to wait. The run keeps going at Monid; the same key picks it up again.
 */
export async function run(provider, endpoint, { body, query, path, maxCost, key = randomUUID(), attempts = 1, timeout = 1200 }) {
  if (!(maxCost >= 0)) throw new CallError(`${provider} ${endpoint}: maxCost is required`);
  const input = { ...(body && { body }), ...(query && { queryParams: query }), ...(path && { pathParams: path }) };
  for (let n = 1; ; n++) {
    try {
      // The question is part of it: a key that is used again for another question never replays the old answer.
      const idem = createHash("sha256").update(JSON.stringify([key, n, provider, endpoint, input])).digest("hex").slice(0, 40);
      return await runOnce({ provider, endpoint, input, maxCost }, idem, timeout);
    } catch (e) {
      if (!e.runId || !e.retry || e.code === "WAIT_TIMEOUT" || n >= attempts) throw e;
      await sleep(5 * n);
    }
  }
}

async function runOnce(request, idem, timeout) {
  const end = Date.now() + timeout * 1000;
  let r = await monid("POST", "/v1/run", request, { "idempotency-key": idem }, end);
  const runId = r.runId;
  for (let pause = 3; GOING.has(r.status); pause = Math.min(15, pause * 1.4)) {
    if (Date.now() > end) throw new CallError(`run ${runId} is still going after ${timeout}s`, { retry: true, runId, code: "WAIT_TIMEOUT" });
    await sleep(pause);
    r = await monid("GET", `/v1/runs/${runId}`);
  }
  // A key that was used before is answered with the finished run, but without its output and cost.
  if (r.output === undefined && !r.cost) r = await monid("GET", `/v1/runs/${runId}`);
  const usd = r.cost?.value || 0;
  const status = r.providerResponse?.httpStatus || 200;
  if (r.status === "COMPLETED" && status < 400) return { output: r.output, usd, runId };
  const why = r.providerResponse?.error || r.reason || r.message || r.output || "";
  throw new CallError(
    `${request.provider} ${request.endpoint} run ${runId} ${r.status} (provider HTTP ${status}): ${(typeof why === "string" ? why : JSON.stringify(why)).slice(0, 500)}`,
    {
      runId, usd,
      retry: r.status === "FAILED" || r.status === "TIMED_OUT" || (r.status === "COMPLETED" && (status === 429 || status >= 500)),
      providerStatus: r.status === "COMPLETED" ? status : undefined,
    });
}

/** What one job may spend, in US dollars. Calls running side by side cannot pass the limit together. */
export class Budget {
  constructor(limit = Infinity) {
    this.limit = limit;
    this.usd = 0; // spent so far
    this.held = 0; // set aside for calls that are still running
  }
  fits(usd) {
    return this.usd + this.held + usd <= this.limit + 1e-9;
  }
}

/** `runFirst`, with a provider's "no such thing" given back as `output: null` instead of an error. */
export async function lookup(routes, options) {
  try {
    const r = await runFirst(routes, options);
    return { ...r, output: r.output ?? null };
  } catch (e) {
    if (e instanceof CallError && e.providerStatus === 404) return { output: null, usd: e.usd, runId: e.runId, route: undefined };
    throw e;
  }
}

/** What a `pick` throws when the answer is an empty list: the same as a provider's 404. */
export const nothing = (what = "no results") => new CallError(what, { providerStatus: 404 });

export const overBudget = (b) => new CallError(`the spending limit of $${b.limit.toFixed(2)} is reached ($${b.usd.toFixed(3)} spent)`, { code: "BUDGET", fatal: true });

// Endpoints that failed three times in a row go to the back of the queue for ten minutes, so a job with a hundred
// rows does not wait for the same dead endpoint a hundred times.
const health = new Map();
const nameOf = (r) => `${r.provider} ${r.endpoint} ${r.label || r.body?.route || ""}`.trim();
const isDown = (r) => Math.max(health.get(nameOf(r))?.until || 0, health.get(r.provider)?.until || 0) > Date.now();
function report(r, ok) {
  const h = health.get(nameOf(r)) || { fails: 0, until: 0 };
  h.fails = ok ? 0 : h.fails + 1;
  h.until = h.fails >= 3 ? Date.now() + 600_000 : 0;
  health.set(nameOf(r), h);
}
/** For tests. */
export const forgetHealth = () => health.clear();

/**
 * The same question to several endpoints, cheapest first: the next one is asked only when one is down, too slow,
 * dearer than its limit, or answers something unusable. Returns { output, usd, runId, route }.
 *
 * routes   [{ provider, endpoint, body, query, path, maxCost, pick, label, timeout, weakMiss }]. `pick(output)` turns the
 *          provider's answer into the shape the app uses, and throws when it cannot. A route that is not on Monid has
 *          `send({ timeout })` → { output, usd } instead of a body. `refused` is a pattern: an error that matches it is a
 *          content refusal, and no other endpoint is asked.
 * budget   a Budget. An endpoint that no longer fits is skipped; when none fits the error has code "BUDGET".
 * timeout  seconds for each endpoint.
 *
 * A provider's 404 ("no such person") is an answer, so it is thrown right away like run() does. On a route with
 * `weakMiss` it is not trusted: the next route is asked; its `pick` may throw `nothing()` for an empty list. After an error with code "PROVIDER_OUT" (no key, no credits)
 * every route of that provider is passed over, and stays at the back of the queue for ten minutes.
 */
export async function runFirst(routes, { key = randomUUID(), budget = new Budget(), timeout = 120 } = {}) {
  const order = [...routes].sort((a, b) => isDown(a) - isDown(b));
  const out = new Set();
  let failure, noMatch, paid = 0;
  for (const r of order) {
    if (out.has(r.provider) || !budget.fits(r.maxCost)) continue;
    budget.held += r.maxCost;
    let cost = 0;
    try {
      const got = r.send ? await r.send({ timeout: r.timeout || timeout }) : await run(r.provider, r.endpoint, {
        body: r.body, query: r.query, path: r.path, maxCost: r.maxCost, key: `${key}|${nameOf(r)}`, timeout: r.timeout || timeout,
      });
      cost = got.usd;
      const output = r.pick ? await r.pick(got.output) : got.output;
      report(r, true);
      return { output, usd: paid + cost, runId: got.runId, route: r };
    } catch (e) {
      // A call that was given up on may still be charged, so it counts in full.
      if (e instanceof CallError) cost = Math.max(cost, e.code === "WAIT_TIMEOUT" || e.code === "UNREACHABLE" ? r.maxCost : e.usd);
      if (r.refused?.test(e.message)) Object.assign(e, { fatal: true, code: "REFUSED" });
      if (e.code === "PROVIDER_OUT") {
        out.add(r.provider);
        health.set(r.provider, { until: Date.now() + 600_000 });
        console.warn(e.message);
        failure ||= e;
        continue;
      }
      const miss = e.providerStatus === 404;
      if (!e.fatal) report(r, miss);
      if (e.fatal || (miss && !r.weakMiss)) throw Object.assign(e, { usd: paid + cost });
      if (miss) { noMatch = e; continue; }
      console.warn(`${nameOf(r)} failed: ${String(e.message).slice(0, 200)}`);
      failure = e instanceof CallError ? e : new CallError(`${nameOf(r)}: ${e.message}`);
    } finally {
      budget.held -= r.maxCost;
      budget.usd += cost;
      paid += cost;
    }
  }
  failure ||= noMatch || overBudget(budget);
  throw Object.assign(failure, { usd: paid });
}

// US dollars per million tokens, in and out (Cloudflare's catalogue, 2026-12-29). The gateway's answer has no price,
// so a call's cost is worked out from its token count. A model that is not listed counts as the dearest one here.
const PRICES = {
  "anthropic/claude-haiku-5.5": [0.1, 0.5],
  "anthropic/claude-sonnet-5.6": [2, 10],
  "anthropic/claude-opus-5.6": [4, 20],
  "openai/gpt-6-luna": [0.1, 0.5],
  "openai/gpt-6.2-sol": [2, 10],
  "google/gemini-3.8-flash": [0.75, 3.75],
  "google/gemini-3.5-flash": [1.5, 9],
};
/** Dollars for a model's `usage`, in any of the three shapes. Text the provider had cached costs a tenth. */
export const priceOf = (model, u = {}) => {
  const [i, o] = PRICES[model] || [4, 20];
  const cached = u.cache_read_input_tokens ?? 0, reused = u.input_tokens_details?.cached_tokens ?? 0; // the second is part of input_tokens
  const input = (u.prompt_tokens ?? u.input_tokens ?? 0) - reused * 0.9 + cached * 0.1 + (u.cache_creation_input_tokens ?? 0) * 1.25;
  return (input * i + (u.completion_tokens ?? u.output_tokens ?? 0) * o) / 1e6;
};

/** Model lists for `llm`: the first one is asked, the others are its backups. */
export const FAST = ["anthropic/claude-haiku-5.5", "openai/gpt-6-luna", "google/gemini-3.8-flash"];
export const BEST = ["anthropic/claude-sonnet-5.6", "google/gemini-3.5-flash", "anthropic/claude-opus-5.6"];

/**
 * One LLM call through Cloudflare AI Gateway. `body` is the request of the chosen API. `body.model` is one name, or a
 * list such as FAST or BEST: the next one is asked when a model is unavailable. Returns the raw answer, plus
 * `usd` (worked out from the tokens) and `model`.
 *
 * api      "chat/completions" (OpenAI shape), "messages" (Anthropic shape) or "responses".
 * budget   the job's Budget. Nothing is sent once it is used up; the cost of the answer is added to it, and for a
 *          request that never got an answer the most it can have cost.
 * Billed to the account's prepaid AI Gateway credits, so always set the token limit of the API you use. Current models
 * think before they answer and that counts too: give them 4,000 tokens or more. Do not send `temperature`.
 */
export async function llm(body, { api = "chat/completions", gateway: name = process.env.AI_GATEWAY_ID || "default", budget } = {}) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!account) throw new CallError("CLOUDFLARE_ACCOUNT_ID is not set", { fatal: true });
  return firstModel(body.model, budget, async (model, lose) => {
    const request = { ...body, model, ...(body.messages && { messages: body.messages.map(rightTypes) }) };
    // OpenAI's reasoning models know the limit under another name.
    if (api === "chat/completions" && /^openai\/(gpt-[5-9]|o\d)/.test(model) && request.max_tokens) {
      request.max_completion_tokens = request.max_tokens;
      delete request.max_tokens;
    }
    const most = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens;
    const answer = await gateway(account, `v1/${api}`, request, name, () => lose(mostOf(model, request, most)));
    return Object.assign(answer, { usd: priceOf(model, answer.usage), model });
  });
}

// Servers often send a PNG as image/jpeg, and Claude refuses a picture whose type is wrong. The bytes decide.
const rightTypes = (m) => (Array.isArray(m.content) ? { ...m, content: m.content.map((p) => {
  const [, data] = p.type === "image_url" ? /^data:[^;,]*;base64,(.*)$/s.exec(p.image_url?.url || "") || [] : [];
  const type = data && imageType(Buffer.from(data.slice(0, 24), "base64"));
  return type ? { ...p, image_url: { ...p.image_url, url: `data:${type};base64,${data}` } } : p;
}) } : m);

/** The type of a picture, read from its first bytes, or undefined. */
export function imageType(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b.toString("latin1", 1, 4) === "PNG") return "image/png";
  if (b.toString("latin1", 0, 3) === "GIF") return "image/gif";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
}

const gateway = (account, path, body, name, unanswered) => http(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/${path}`, {
  body, unanswered, who: "AI Gateway", tries: 3, key: process.env.CLOUDFLARE_API_TOKEN?.trim(), headers: { "cf-aig-gateway-id": name },
  hints: { 401: ". Set the AI_GATEWAY_TOKEN secret: an API token with AI Gateway Run." },
});

/** The most a request can cost: a token for every 3 characters, 3,000 for a picture, 60,000 for a video, and an answer of the full length. */
const mostOf = (model, request, maxTokens = 4000) => {
  let media = 0;
  const text = JSON.stringify(request, (k, v) => {
    if (k === "fileData" || (k === "mimeType" && /^(video|audio)/.test(v))) media += 60_000;
    else if (typeof v === "string" && /^data:/.test(v)) media += 3000;
    else if (k !== "data") return v;
  });
  return priceOf(model, { prompt_tokens: text.length / 3 + media, completion_tokens: maxTokens });
};

// Asks the models in order until one answers, and books what that cost. A model that was asked and never answered may
// still be billed, so it counts with the most it can have cost. `call` gets the model and a function that notes this.
async function firstModel(models, budget, call) {
  models = [models].flat();
  let lost = 0;
  for (const [i, model] of models.entries()) {
    if (budget && !budget.fits(1e-6)) throw Object.assign(overBudget(budget), { usd: lost });
    try {
      const r = await call(model, (usd) => {
        lost += usd;
        if (budget) budget.usd += usd;
      });
      if (budget) budget.usd += r.usd;
      r.usd += lost;
      return r;
    } catch (e) {
      if (e.fatal || i === models.length - 1) throw Object.assign(e, { usd: (e.usd || 0) + lost });
      console.warn(`${model} failed, asking ${models[i + 1]}: ${String(e.message).slice(0, 200)}`);
    }
  }
}

/**
 * The common case of `llm`: a system text and a prompt in, text out. With `json` the answer is parsed, and asked for
 * once more when it is not JSON. Returns { text, data, usd, model }. An error carries `usd`, what was spent anyway.
 * `prompt` is a string, or a list of content parts when there are images.
 */
export async function ask({ system, prompt, model = FAST, maxTokens = 4000, json = false, budget }) {
  const messages = [{ role: "system", content: systemText(system, json) }, { role: "user", content: prompt }].filter((m) => m.content);
  return readAnswer({ json, maxTokens }, async () => {
    const r = await llm({ model, max_tokens: maxTokens, messages }, { budget });
    const choice = r.choices?.[0];
    return { text: choice?.message?.content, cut: choice?.finish_reason === "length", end: choice?.finish_reason, usd: r.usd, model: r.model };
  });
}

const systemText = (system, json) => [system, json && "Reply with one JSON value only. No prose, no code fence."].filter(Boolean).join("\n\n");

// `call` gives { text, cut, end, usd, model }. An answer that cannot be used is asked for once more when JSON is wanted.
async function readAnswer({ json, maxTokens }, call) {
  let usd = 0, wrong;
  for (let n = 0; n < (json ? 2 : 1); n++) {
    let r;
    try {
      r = await call();
    } catch (e) {
      throw Object.assign(e, { usd: usd + (e.usd || 0) });
    }
    usd += r.usd;
    const text = String(r.text || "").trim();
    try {
      if (r.cut) throw new Error(`stopped at ${maxTokens} tokens`);
      if (!text) throw new Error(`empty (${r.end || "no choice"})`);
      return { text, data: json ? parseJson(text) : undefined, usd, model: r.model };
    } catch (e) {
      wrong = `The answer of ${r.model} is ${e.message}`;
    }
  }
  throw new CallError(wrong, { usd });
}

/** Models that watch a video with its sound. */
export const WATCH = ["google/gemini-3.8-flash", "google/gemini-3.5-flash"];

/**
 * `ask` for media: `media` is a list of { data: Buffer, type } (video, audio, image) or { youtube: url, seconds } (the
 * first 180 seconds, unless told otherwise, because an hour of video costs about $0.80). The same answer as `ask`. Only Gemini takes video, in its own request shape. One request holds about 20 MB, and base64 adds a third, so
 * keep the files together under 14 MB.
 */
export async function watch({ system, prompt, media, model = WATCH, maxTokens = 8000, json = false, budget }) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!account) throw new CallError("CLOUDFLARE_ACCOUNT_ID is not set", { fatal: true });
  const about = systemText(system, json);
  const input = {
    ...(about && { systemInstruction: { parts: [{ text: about }] } }),
    contents: [{ role: "user", parts: [
      ...media.map((m) => (m.youtube
        ? { fileData: { fileUri: m.youtube, mimeType: "video/mp4" }, videoMetadata: { startOffset: "0s", endOffset: `${m.seconds || 180}s` } }
        : { inlineData: { mimeType: imageType(Buffer.from(m.data)) || m.type, data: Buffer.from(m.data).toString("base64") } })),
      { text: prompt },
    ] }],
    generationConfig: { maxOutputTokens: maxTokens, ...(json && { responseMimeType: "application/json" }) },
  };
  return readAnswer({ json, maxTokens }, () => firstModel(model, budget, async (name, lose) => {
    const r = await gateway(account, "run", { model: name, input }, process.env.AI_GATEWAY_ID || "default", () => lose(mostOf(name, input, maxTokens)));
    const answer = r.candidates ? r : r.result || r;
    const u = answer.usageMetadata || {};
    const c = answer.candidates?.[0];
    return {
      text: (c?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join(""),
      cut: c?.finishReason === "MAX_TOKENS", end: c?.finishReason || answer.promptFeedback?.blockReason, model: name,
      usd: priceOf(name, { prompt_tokens: u.promptTokenCount, completion_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) }),
    };
  }));
}

/** The first JSON object or list in a text, with or without prose or a code fence around it. */
export function parseJson(text) {
  const s = String(text ?? "");
  try { return JSON.parse(s); } catch { /* look inside */ }
  for (let start = s.search(/[[{]/); start >= 0 && start < s.length; ) {
    for (let end = s.length; end > start; end--) {
      if (s[end - 1] !== "}" && s[end - 1] !== "]") continue;
      try { return JSON.parse(s.slice(start, end)); } catch { /* a shorter piece may do */ }
    }
    const next = s.slice(start + 1).search(/[[{]/);
    if (next < 0) break;
    start += 1 + next;
  }
  throw new Error(`not JSON: ${s.slice(0, 200)}`);
}
