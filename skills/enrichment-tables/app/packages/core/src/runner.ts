// @ts-nocheck — cell runner, ported in place. enrichment.test.ts locks the results.
// Compute one cell. ctx = Map(columnName → { display, value }) for the row.
// Returns { status: "done" | "skipped", display, value, usd, note? }. Throws on real failure; the error's `usd` is what
// was spent before it. Everything a cell does counts against one spending limit, cellLimit(col).
import { createHash } from "node:crypto";
import { page, verifyEmail, webSearch } from "@app/client/steps";
import { byId, customRoute, presetLimit, VERIFY_RATE } from "./presets";
import { compileFormula as parseFormula, runFormula as evalFormula } from "./formula";
import { tokens, lookup as column, render, renderDeep, getPath, display, isEmpty, resolveToken } from "./template";
import { Budget, DEFAULT_MODEL, llm, lookup, MODELS, modelsFor } from "./tools";

// ---------- formulas ----------
// Expressions run in formula.ts, not in the server process. A saved formula cannot read
// process.env or call the host Function constructor.
export function compileFormula(expr) {
  return parseFormula(expr);
}

export function runFormula(expr, ctx) {
  return evalFormula(expr, ctx, column);
}

const truthy = (v: unknown) => !(v == null || v === false || v === "" || v === 0 || (Array.isArray(v) && !v.length));

// ---------- tools ----------
function pickValue(result: unknown, paths?: string[]) {
  for (const p of paths || []) {
    const v = getPath(result, p);
    if (!isEmpty(v)) return v;
  }
  return (paths && paths.length) ? "" : result;
}

// Run one enrichment preset. → { result, picked, skipped?, noMatch? }
// On its own a preset has its backup endpoints behind it. As a waterfall step (`step`) it asks only its own provider,
// because the other steps are its backups. What it costs is counted in `budget`.
async function runPreset(cfg: any, ctx: any, key: string, budget: Budget, step = false) {
  const preset = byId[cfg.preset];
  if (!preset) throw new Error(`unknown enrichment ${cfg.preset}`);
  const missing = [];
  let routes;
  if (preset.id === "custom") {
    let tpl;
    try { tpl = JSON.parse(cfg.body || "{}"); } catch (e) { throw new Error(`custom endpoint: the input is not JSON (${e.message})`); }
    const input = renderDeep(tpl, ctx, missing);
    if (missing.length && cfg.skipIfMissing !== false) return { skipped: `empty: ${missing.join(", ")}` };
    routes = [customRoute(cfg.tool, input, cfg.maxUsd)];
  } else {
    const inp = {};
    for (const f of preset.inputs) {
      const v = render(cfg.inputs?.[f.key] ?? "", ctx).trim();
      if (v) inp[f.key] = v;
      else if (f.required) missing.push(f.label);
    }
    if (missing.length) return { skipped: `empty: ${missing.join(", ")}` };
    if (preset.local) return { result: inp, picked: inp.value ?? "" };
    routes = preset.routes(inp);
    if (!routes.length) return { skipped: "not enough inputs" };
    if (step) routes = routes.slice(0, 1);
  }
  const { output } = await lookup(routes, { key, budget });
  if (output == null) return { result: null, picked: "", noMatch: true };
  const result = preset.shape ? preset.shape(output) : output;
  return { result, picked: pickValue(result, cfg.pick ? [cfg.pick] : preset.pick), noMatch: result == null };
}

async function runEnrich(col: any, ctx: any, key: string, budget: Budget) {
  const r = await runPreset(col.config, ctx, key, budget);
  if (r.skipped) return { status: "skipped", display: "", value: null, note: r.skipped };
  if (r.noMatch) return { status: "done", display: "", value: { noMatch: true }, note: "no match" };
  return { status: "done", display: display(r.picked), value: r.result };
}

// Try each step until one returns a value. A step whose provider is down is passed over. With `verify`, an address the
// finder did not check itself is checked: "ok" stops the waterfall, "catch_all" and "unknown" are kept as a fallback
// while later steps try, "invalid" and "disposable" are dropped.
const RANK = { ok: 3, catch_all: 2, unknown: 1 };
async function runWaterfall(col: any, ctx: any, key: string, budget: Budget) {
  const steps = col.config.steps || [];
  const verifyEmails = !!col.config.verify;
  const tried = [];
  const verdicts = new Map();
  let best = null, ran = 0, failure = null;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    let r;
    try {
      r = await runPreset(s, ctx, `${key}-s${i}`, budget, true);
    } catch (e) {
      tried.push({ step: s.preset, error: String(e.message || e).slice(0, 200) });
      failure = e;
      if (e.fatal) break;
      continue;
    }
    if (r.skipped) { tried.push({ step: s.preset, skipped: r.skipped }); continue; }
    ran++;
    const v = display(r.picked).trim();
    if (!v) { tried.push({ step: s.preset, value: null }); continue; }
    let verdict = null;
    if (verifyEmails && v.includes("@")) {
      verdict = r.result?.status === "ok" ? "ok" : verdicts.get(v.toLowerCase());
      if (!verdict) {
        try { verdict = (await lookup(verifyEmail(v), { key: stableKey(key, "verify", v.toLowerCase()), budget })).output || "unknown"; } catch { verdict = "unknown"; }
        verdicts.set(v.toLowerCase(), verdict);
      }
    }
    tried.push({ step: s.preset, value: v, verify: verdict });
    if (verdict === "invalid" || verdict === "disposable") continue;
    if (!best || (RANK[verdict] ?? 3) > (RANK[best.verify] ?? 3)) best = { value: v, source: s.preset, verify: verdict, result: r.result };
    if (!verifyEmails || verdict === "ok") break;
  }
  // Nothing found while a provider was down is not "nobody knows": the cell shows the error and can run again.
  if (!best && failure) throw failure;
  if (!ran) return { status: "skipped", display: "", value: { tried }, note: "every step had empty inputs" };
  return {
    status: "done",
    display: best ? best.value : "",
    value: { value: best?.value ?? null, source: best?.source ?? null, verify: best?.verify ?? null, tried, result: best?.result ?? null },
  };
}

// ---------- AI ----------
const AI_SYSTEM = `You fill ONE cell of a spreadsheet for a go-to-market team.
Reply with only the value for the cell. No preamble, no markdown, no quotes.
If you cannot find or infer the answer, reply with nothing at all (an empty reply).
Never explain what you cannot do, never apologise, never guess facts.`;

const WEB_TOOLS = [
  { type: "function", function: { name: "web_search", description: "Google search. Returns top results (title, link, snippet).", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } } },
  { type: "function", function: { name: "read_page", description: "Read the text of a web page.", parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } } },
];

function parseFields(text: unknown, fields: string[]) {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  let obj = {};
  if (m) { try { obj = JSON.parse(m[0]); } catch {} }
  const out = {};
  for (const f of fields) out[f] = obj[f] ?? obj[f.toLowerCase()] ?? "";
  return out;
}

export async function askAi({ prompt, model, web, fields, maxSteps = 6, key = "ai", budget = new Budget(AI_LIMIT.web) }: { prompt: string; model?: string; web?: boolean; fields?: string[]; maxSteps?: number; key?: string; budget?: Budget }) {
  const sources = [];
  let sys = AI_SYSTEM;
  if (fields?.length) sys += `\nReply with ONE JSON object with exactly these keys: ${JSON.stringify(fields)}. Use "" for unknown values.`;
  if (web) sys += `\nYou can use web_search and read_page. Search first, read the best 1–2 pages, then answer. Keep it short.`;
  const messages = [{ role: "system", content: sys }, { role: "user", content: prompt }];
  let text = "";
  for (let step = 0; step < (web ? maxSteps : 1); step++) {
    const last = web && step === maxSteps - 1;
    const res = await llm({
      model: modelsFor(model),
      max_tokens: 4000,
      messages: last ? [...messages, { role: "user", content: "Answer now with what you have." }] : messages,
      ...(web ? { tools: WEB_TOOLS, ...(last && { tool_choice: "none" }) } : {}),
    }, { budget });
    const choice = res.choices?.[0];
    const msg = choice?.message || {};
    if (!msg.tool_calls?.length) {
      if (choice?.finish_reason === "length") throw new Error("the model ran out of room before it answered; make the prompt shorter");
      text = msg.content || "";
      break;
    }
    messages.push(msg);
    for (const call of msg.tool_calls) {
      let args = {};
      try { args = JSON.parse(call.function.arguments || "{}"); } catch {}
      let out;
      try {
        if (call.function.name === "web_search") {
          const q = String(args.query || "").slice(0, 300);
          // Keyed by the query, not the model's call id, so a restart replays the same search.
          out = (await lookup(webSearch({ q }), { key: stableKey(key, "search", q), budget })).output.map(({ title, url, snippet }) => ({ title, url, snippet }));
        } else if (call.function.name === "read_page") {
          const url = /^https?:\/\//.test(args.url || "") ? args.url : `https://${args.url}`;
          const r = await lookup(page(url, { chars: 12000 }), { key: stableKey(key, "page", url), budget });
          sources.push(url);
          out = r.output?.text || "nothing to read";
        } else out = "unknown tool";
      } catch (e) {
        if (e.fatal && e.code !== "BUDGET") throw e;
        out = `error: ${String(e.message || e).slice(0, 200)}`;
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: typeof out === "string" ? out : JSON.stringify(out) });
    }
  }
  text = String(text).trim().replace(/^["']|["']$/g, "");
  if (fields?.length) {
    const obj = parseFields(text, fields);
    return { value: { ...obj, ...(sources.length ? { sources } : {}) }, display: display(obj), usd: budget.usd };
  }
  return { value: { answer: text, ...(sources.length ? { sources } : {}) }, display: text, usd: budget.usd };
}

async function runAi(col: any, ctx: any, key: string, budget: Budget) {
  const cfg = col.config;
  const missing = [];
  const prompt = render(cfg.prompt, ctx, missing);
  const toks = tokens(cfg.prompt);
  if (toks.length && missing.length === toks.length) return { status: "skipped", display: "", value: null, note: "all inputs empty" };
  const r = await askAi({ prompt, model: cfg.model, web: !!cfg.web, fields: (cfg.fields || []).filter(Boolean), maxSteps: cfg.maxSteps || 6, key, budget });
  return { status: "done", display: r.display, value: r.value };
}

// ---------- HTTP API ----------
async function runHttp(col: any, ctx: any) {
  const cfg = col.config;
  const missing = [];
  const url = render(cfg.url, ctx, missing);
  if (!url || missing.length) return { status: "skipped", display: "", value: null, note: `empty: ${missing.join(", ")}` };
  let headers = {};
  if (cfg.headers) { try { headers = renderDeep(JSON.parse(cfg.headers), ctx); } catch (e) { throw new Error(`headers are not JSON (${e.message})`); } }
  let body;
  const method = (cfg.method || "GET").toUpperCase();
  if (cfg.body && method !== "GET") {
    try { body = JSON.stringify(renderDeep(JSON.parse(cfg.body), ctx)); } catch (e) { throw new Error(`body is not JSON (${e.message})`); }
    headers["content-type"] ||= "application/json";
  }
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(30_000) });
  const txt = await res.text();
  let value = txt;
  try { value = JSON.parse(txt); } catch {}
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${String(txt).slice(0, 200)}`);
  const picked = cfg.pick ? getPath(value, cfg.pick) : value;
  return { status: "done", display: display(picked), value: typeof value === "object" ? value : { body: value } };
}

// ---------- entry ----------
export async function runCell(col: any, ctx: any, key: string) {
  const budget = new Budget(cellLimit(col));
  try {
    return { ...(await runTyped(col, ctx, key, budget)), usd: budget.usd };
  } catch (e) {
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { usd: budget.usd });
  }
}

async function runTyped(col: any, ctx: any, key: string, budget: Budget) {
  const cfg = col.config || {};
  if (cfg.runIf && String(cfg.runIf).trim()) {
    let ok = false;
    try { ok = truthy(runFormula(cfg.runIf, ctx)); } catch (e) { throw new Error(`run condition: ${e.message}`); }
    if (!ok) return { status: "skipped", display: "", value: null, note: "run condition is false" };
  }
  switch (col.type) {
    case "formula": {
      const v = runFormula(cfg.expr, ctx);
      return { status: "done", display: display(v), value: v != null && typeof v === "object" ? v : null };
    }
    case "enrich": return runEnrich(col, ctx, key, budget);
    case "waterfall": return runWaterfall(col, ctx, key, budget);
    case "ai": return runAi(col, ctx, key, budget);
    case "http": return runHttp(col, ctx);
    default: return { status: "done", display: ctx.get(col.name)?.display ?? "", value: null };
  }
}

// ---------- money (US dollars per row) ----------
const isBest = (cfg: any) => cfg.model === MODELS[1].id;
export const AI_LIMIT = { plain: 0.1, web: 0.25 };

/** The usual price of one row, for the preview. A waterfall is counted as if every step had to run. */
export function estimate(col: any): number {
  const cfg = col.config || {};
  if (col.type === "enrich") return cfg.preset === "custom" ? Number(cfg.maxUsd) || 0 : byId[cfg.preset]?.rate || 0;
  if (col.type === "waterfall") return (cfg.steps || []).reduce((s, x) => s + (byId[x.preset]?.rate || 0), 0) + (cfg.verify ? VERIFY_RATE : 0);
  if (col.type === "ai") return cfg.web ? (isBest(cfg) ? 0.08 : 0.012) : (isBest(cfg) ? 0.01 : 0.0005);
  return 0;
}

/** The most one run of a cell may cost. `maxUsd` in the column's settings replaces the usual limit. */
export function cellLimit(col: any): number {
  const cfg = col.config || {};
  if (cfg.maxUsd !== undefined && cfg.maxUsd !== "" && Number(cfg.maxUsd) >= 0) return Number(cfg.maxUsd);
  if (col.type === "enrich") return presetLimit(cfg.preset);
  if (col.type === "waterfall") return (cfg.steps || []).reduce((s, x) => s + presetLimit(x.preset, { step: true }), 0);
  if (col.type === "ai") return cfg.web ? AI_LIMIT.web : AI_LIMIT.plain;
  return 0;
}

export { resolveToken };

// Same attempt + same request replays a finished tool run instead of paying again.
export function stableKey(key, kind, payload) {
  const h = createHash("sha256").update(`${kind}\n${payload}`).digest("hex").slice(0, 20);
  return `${key}-${h}`;
}
