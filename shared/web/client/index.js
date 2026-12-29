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
 */
export class CallError extends Error {
  constructor(message, { retry = false, code, runId, providerStatus, usd = 0 } = {}) {
    super(message);
    this.name = "CallError";
    Object.assign(this, { retry, code, runId, providerStatus, usd });
  }
}

// One HTTP request. Retries network errors, 429 and 5xx.
async function http(url, { method = "POST", body, headers, key, tries = 5, who, hints = {} }) {
  const h = { "content-type": "application/json", "user-agent": UA, ...headers };
  if (key) h.authorization = `Bearer ${key}`;
  for (let n = 0; ; n++) {
    let wait = Math.min(60, 3 * 2 ** n) + Math.random() * 2;
    const last = n >= tries - 1;
    let res, raw;
    try {
      res = await fetch(url, { method, headers: h, body: body && JSON.stringify(body), signal: AbortSignal.timeout(330_000) });
      raw = await res.text();
    } catch (e) {
      if (last) throw new CallError(`${who} unreachable: ${e.cause?.code || e.message}`, { retry: true });
      await sleep(wait);
      continue;
    }
    let d;
    try { d = JSON.parse(raw); } catch { d = null; }
    // Monid answers a run with the provider's own status, so an answer that holds a run is an answer.
    if (d && (res.ok || d.runId)) return d;
    const code = d?.errorCode;
    const why = d?.message || d?.errors?.[0]?.message || d?.error?.message || raw.slice(0, 300);
    const retry = res.ok || res.status === 429 || res.status >= 500 || code === "IDEMPOTENCY_KEY_IN_USE";
    if (!retry || last) throw new CallError(`${who} ${res.status} ${code || ""}: ${why}${hints[res.status] || ""}`, { retry, code });
    const after = Number(res.headers.get("retry-after"));
    if (after > 0) wait = after + 1;
    await sleep(wait);
  }
}

const monid = (method, path, body, headers) => http(MONID + path, {
  method, body, headers, who: "Monid", key: process.env.MONID_API_KEY?.trim(),
  hints: { 401: ". No valid Monid key: set the MONID_API_KEY secret.", 402: ". Top up at https://app.monid.ai/wallet" },
});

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
      const idem = createHash("sha256").update(`${key}#${n}`).digest("hex").slice(0, 40);
      return await runOnce({ provider, endpoint, input, maxCost }, idem, timeout);
    } catch (e) {
      if (!e.runId || !e.retry || e.code === "WAIT_TIMEOUT" || n >= attempts) throw e;
      await sleep(5 * n);
    }
  }
}

async function runOnce(request, idem, timeout) {
  let r = await monid("POST", "/v1/run", request, { "idempotency-key": idem });
  const runId = r.runId;
  const end = Date.now() + timeout * 1000;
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

/**
 * One LLM call through Cloudflare AI Gateway. `body` is the request of the chosen API; model names look like
 * "anthropic/claude-sonnet-5.6". Returns the raw answer.
 * api: "chat/completions" (OpenAI shape), "messages" (Anthropic shape) or "responses".
 * Billed to the account's prepaid AI Gateway credits, so always set the token limit of the API you use.
 */
export async function llm(body, { api = "chat/completions", gateway = process.env.AI_GATEWAY_ID || "default" } = {}) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!account) throw new CallError("CLOUDFLARE_ACCOUNT_ID is not set");
  return http(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1/${api}`, {
    body, who: "AI Gateway", tries: 3, key: process.env.CLOUDFLARE_API_TOKEN?.trim(), headers: { "cf-aig-gateway-id": gateway },
    hints: { 401: ". Set the AI_GATEWAY_TOKEN secret: an API token with AI Gateway Run." },
  });
}
