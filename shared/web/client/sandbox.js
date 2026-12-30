// Sandboxes: short-lived second containers for work that must not run inside the app (a coding agent, a video render).
// The app says how big they are with `"sandbox": "standard-2"` in app.json and what is in them with sandbox/Dockerfile.
// They need Cloudflare or `app.mjs dev`; `available()` tells.
//
//   await open("run-7", { minutes: 30 });
//   await write("run-7", "/work/job.json", JSON.stringify(job));
//   const { exit, stdout } = await exec("run-7", "node /work/run.mjs", { timeout: 60 });
//   await close("run-7");
//
// Long work: start it in the background (`setsid nohup … &`) and look at its files with later calls, so that a restart
// of the app loses nothing. Inside, http://app.internal/sandbox/… is the app; those requests carry the header
// `x-sandbox: <name>`, which only the Worker can set. No key is ever in a sandbox: models are asked through `relay`.
import { CallError, overBudget, priceOf, timing } from "./index.js";

export const available = () => !!process.env.SANDBOX_URL;

async function call(name, action, { method = "POST", body, timeout = 60 } = {}) {
  if (!available()) throw new CallError("Sandboxes work on Cloudflare and under `app.mjs dev` only", { fatal: true });
  if (!/^[a-z0-9-]{1,60}$/.test(name)) throw new CallError(`not a sandbox name: ${name}`);
  let r;
  try {
    r = await fetch(`${process.env.SANDBOX_URL}/${name}/${action}`, { method, body, signal: AbortSignal.timeout(timeout * 1000) });
  } catch (e) {
    throw new CallError(`sandbox ${name} did not answer: ${e.cause?.code || e.message}`, { retry: true });
  }
  if (r.ok || (r.status === 404 && method === "GET")) return r;
  // GONE: it ended or was stopped, and its files with it.
  throw new CallError(`sandbox ${name}: ${(await r.text()).slice(0, 500)}`, { retry: r.status >= 500, code: r.status === 410 ? "GONE" : undefined });
}

/**
 * Start a sandbox, or find the one of this name that is still up → { fresh }. It is stopped after `minutes`, whatever
 * happens to the app. `files` lets it read and write the app's stored files at http://files.internal/<key>: only for
 * work whose commands the app wrote itself.
 */
export async function open(name, { minutes = 60, size, files = false } = {}) {
  for (let n = 0; ; n++) {
    try {
      return await (await call(name, "open", { body: JSON.stringify({ minutes, size, files }), timeout: 180 })).json();
    } catch (e) {
      if (!e.retry || n >= 2) throw e;
      await new Promise((r) => setTimeout(r, 3 * timing.second * (n + 1)));
    }
  }
}

/** Run a bash command → { exit, stdout, stderr }. 124 is the exit code of one that ran into `timeout` (seconds). */
export async function exec(name, command, { env, cwd, timeout = 60 } = {}) {
  return (await call(name, "exec", { body: JSON.stringify({ command, env, cwd, timeout }), timeout: timeout + 30 })).json();
}

export async function write(name, path, data) {
  await call(name, `file?path=${encodeURIComponent(path)}`, { method: "PUT", body: data, timeout: 300 });
}

/** A file as a Buffer, or null. */
export async function read(name, path) {
  const r = await call(name, `file?path=${encodeURIComponent(path)}`, { method: "GET", timeout: 300 });
  return r.status === 404 ? null : Buffer.from(await r.arrayBuffer());
}

export async function close(name) {
  await call(name, "close");
}

const modelName = (api, model) => (api === "responses" ? `openai/${model}` : `anthropic/${String(model).replace(/-\d{8}$/, "").replace(/-(\d+)-(\d+)$/, "-$1.$2")}`);

/**
 * Passes a coding agent's own model request on to AI Gateway and its answer back as it comes, unchanged.
 * Only the model gets the name the gateway knows it by.
 * `api` is "messages" (Claude Code) or "responses" (Codex), `body` the request as text, `headers` the agent's.
 * Refuses once `budget` is used up. `onCost(usd, model)` is called when an answer has ended.
 */
export async function relay({ api, body, headers = {} }, { budget, onCost } = {}) {
  const refuse = (status, message) => Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status });
  let request;
  try { request = JSON.parse(body); } catch { return refuse(400, "not JSON"); }
  const model = modelName(api, request.model);
  if (budget && !budget.fits(1e-6)) return refuse(403, overBudget(budget).message);
  const { CLOUDFLARE_ACCOUNT_ID: account, AI_GATEWAY_ID: gateway = "default", CLOUDFLARE_API_TOKEN: key } = process.env;
  const from = new Headers(headers), to = { "content-type": "application/json", "cf-aig-gateway-id": gateway };
  for (const [name, value] of from) if (name.startsWith("anthropic-") || name.startsWith("openai-")) to[name] = value;
  if (key) to.authorization = `Bearer ${key.trim()}`; // on Cloudflare the Worker adds it
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1/${api}`, { method: "POST", headers: to, body: JSON.stringify({ ...request, model }) });
  const type = r.headers.get("content-type") || "application/json", keep = { "content-type": type };
  for (const name of ["retry-after", "request-id"]) if (r.headers.get(name)) keep[name] = r.headers.get(name);
  if (!r.ok || !r.body) return new Response(r.body, { status: r.status, headers: keep });

  const usage = {}, decoder = new TextDecoder();
  let rest = "", length = 0, booked = false;
  const look = (json) => {
    let e;
    try { e = JSON.parse(json); } catch { return; }
    for (const u of [e.usage, e.message?.usage, e.response?.usage]) for (const [k, v] of Object.entries(u || {})) if (v !== null) usage[k] = v;
  };
  const read = (chunk) => {
    length += chunk?.length || 0;
    rest += decoder.decode(chunk, { stream: !!chunk });
    if (!type.includes("event-stream")) return;
    const lines = rest.split("\n");
    rest = lines.pop();
    for (const line of lines) if (line.startsWith("data:") && line.includes('"usage"')) look(line.slice(5));
  };
  const book = (cut) => {
    if (booked) return;
    booked = true;
    if (!type.includes("event-stream")) look(rest);
    // An answer that was cut off has not said how long it is. An event is about 25 bytes for each byte of text.
    if (cut) usage.output_tokens = Math.max(usage.output_tokens || 0, Math.ceil(length / 100));
    const usd = priceOf(model, usage);
    if (budget) budget.usd += usd;
    onCost?.(usd, model);
  };
  const reader = r.body.getReader();
  return new Response(new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { read(); book(false); return controller.close(); }
        read(value);
        controller.enqueue(value);
      } catch (e) { book(true); controller.error(e); }
    },
    async cancel(why) { book(true); await reader.cancel(why); },
  }), { status: r.status, headers: keep });
}
