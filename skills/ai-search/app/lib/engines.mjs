// AI answer engines. Seven public assistants, asked as a buyer would ask them; OpenAI's and Google's models asked over their
// API with web search, to compare with the apps; and three coding agents without the web.
import { askAssistant, askModel, ASSISTANTS } from "@app/client/seo";
import { fresh, lanes, talk } from "./tools.mjs";

const NAMES = { copilot: "Copilot (Bing)" };
const app = (id) => { const { name, usd } = ASSISTANTS.find((a) => a.id === id); return { id, name: NAMES[id] || name, group: "app", usd }; };
export const ENGINES = [
  ...["chatgpt", "aio", "aimode", "gemini", "copilot", "perplexity", "claude"].map(app),
  // The same model families over their API (with web search): many trackers only call the API, and its answers are not what
  // a buyer sees in the app.
  { id: "gpt_api", name: "OpenAI API", group: "api", pair: "chatgpt", maker: "openai", usd: 0.012 },
  { id: "gemini_api", name: "Gemini API", group: "api", pair: "gemini", maker: "google", usd: 0.02 },
  // Coding agents: the model alone, no web, with a coding-agent system prompt. Asked only the
  // developer prompts (audience 'dev'): which library / SDK / API would the agent pick and how would it install it.
  // The backup is a model of the same maker, so the answer stays that maker's.
  { id: "agent_claude", name: "Claude (coding agent)", group: "agent", usd: 0.03, model: ["anthropic/claude-sonnet-5.6", "anthropic/claude-opus-5.6"] },
  { id: "agent_gpt", name: "GPT (coding agent)", group: "agent", usd: 0.03, model: ["openai/gpt-6.2-sol", "openai/gpt-6-luna"] },
  { id: "agent_gemini", name: "Gemini (coding agent)", group: "agent", usd: 0.03, model: ["google/gemini-3.5-flash", "google/gemini-3.8-flash"] },
];
export const AGENT_SYSTEM = "You are an autonomous coding agent working in the user's terminal and repository (like Claude Code, Cursor or Codex). The user gives you a task. Pick the libraries, SDKs, APIs and services you would really use, say why in one line each, give the exact install commands with package names and versions, and write the code you would write. Be concrete; do not ask questions.";
// Which prompts an engine answers: coding-agent engines only the developer prompts.
export const engineFits = (e, p) => (engine(e) && engine(e).group === "agent" ? p.audience === "dev" : true);
export const engine = (id) => ENGINES.find((e) => e.id === id);
// Each consumer app and the API that runs the same model family. Perplexity and Claude have no separate API engine.
export const APP_API_PAIRS = [["chatgpt", "gpt_api"], ["gemini", "gemini_api"], ["aio", "gemini_api"], ["aimode", "gemini_api"], ["copilot", "gpt_api"]];

export const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };
// Strip Google text-fragment anchors and tracking so the same page counts once.
export function cleanUrl(u) {
  try { const x = new URL(u); x.hash = ""; for (const k of [...x.searchParams.keys()]) if (/^utm_|^srsltid$/.test(k)) x.searchParams.delete(k); return x.toString(); } catch { return u; }
}

export function sourcesOf(list) {
  const out = [], seen = new Set();
  for (const s of list || []) {
    if (!s?.url || /google\.com\/goto|google\.com\/search/.test(s.url)) continue;
    const u = cleanUrl(s.url);
    if (seen.has(u)) continue;
    seen.add(u);
    out.push({ url: u, domain: hostOf(u), title: String(s.title || "").slice(0, 200), position: out.length + 1 });
  }
  return out;
}

// The prompt's own country wins over the brand's (answers change by country).
export const countryOf = (p, b) => (p && p.country) || b.country || "US";

async function answer(b, { prompt: p, engine: id }, ctx) {
  const e = engine(id), what = `answer: ${id}`, country = countryOf(p, b);
  if (e.group === "agent") return talk(ctx, what, { system: AGENT_SYSTEM, prompt: p.prompt, model: e.model });
  // The key is this job's: when the job starts over, it gets the answers it already paid for.
  const key = `${p.id}-${id}`;
  if (e.group === "app") return fresh(ctx, what, askAssistant(id, p.prompt, { country }), key);
  // A model may ignore the location of its web search, so a prompt with its own country says so.
  return fresh(ctx, what, askModel(e.maker, p.country ? `${p.prompt}\n\n(I am in ${p.country}.)` : p.prompt, { country }), key);
}

// items: [{ prompt, engine }] → onAnswer(item, { ok, text, sources, fanout, model, error }) for each, as they land.
// stop(): async, true when the job was cancelled; nothing new starts after that. Returns how many were not asked because
// the job reached its spending limit.
export async function ask(b, items, ctx, onAnswer, progress = () => {}, stop = async () => false) {
  let done = 0;
  const noRoom = [];
  const one = async (item, list) => {
    if (await stop()) return;
    let a;
    try {
      const r = await answer(b, item, ctx);
      const text = String(r?.text || "").trim();
      const links = r?.citations?.length ? r.citations : (text.match(/https?:\/\/[^\s)\]"'>]+/g) || []).map((url) => ({ url }));
      a = text
        ? { ok: true, text, sources: sourcesOf(links), fanout: [...new Set(r.queries || [])].slice(0, 30), model: String(r.model || "").slice(0, 80), error: null }
        : { ok: false, error: item.engine === "aio" ? "no AI Overview for this query" : "empty answer" };
    } catch (e) {
      if (e.code === "BUDGET") { list.push(item); return; }
      a = { ok: false, error: String(e.message).slice(0, 300) };
    }
    await onAnswer(item, { text: "", sources: [], fanout: [], model: "", ...a });
    progress(`answers ${++done} of ${items.length}`);
  };
  await lanes(items, 8, (item) => one(item, noRoom));
  // Answers in flight hold back their highest price, so the last ones may find no room until the others are paid.
  const left = [];
  for (const item of noRoom) await one(item, left);
  return left.length;
}
