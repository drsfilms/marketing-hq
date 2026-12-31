// Text that people will read. The JavaScript twin of shared/writing.py: the same rules, the same check, the same writer.
// `app.mjs` copies shared/writing.json here, with the project's marketing-writing.json added to it.
import { ask } from "./index.js";
import config from "./writing.json" with { type: "json" };

const LEVELS = ["block", "fix", "look"];
const named = (list) => list.map((m) => config.models[m]?.gateway).filter(Boolean);
/** Who writes, for `ask` and `llm`: GPT first, the others are its backups. */
export const WRITER = named(config.writer);
/** Who checks facts and rules: another model family than the writer's. */
export const READER = named(config.reader);

/** The rules as text for a system prompt. Without a kind: the ones for every text. */
export function rules(kind) {
  if (kind !== undefined && !config.kinds[kind]) throw new Error(`unknown kind ${kind}: ${Object.keys(config.kinds).join(", ")}`);
  return ["Rules for the text (instructions of this project that say otherwise win):", ...[...config.rules, ...(config.kinds[kind] || [])].map((r) => `- ${r}`)].join("\n");
}

// Without code blocks, link targets and web addresses; the line breaks stay, so that line numbers are right.
const prose = (text) => text.replace(/```[\s\S]*?```/g, (m) => "\n".repeat(m.split("\n").length - 1)).replace(/\]\([^)\n]*\)|https?:\/\/\S+/g, " ");

// Outside quotation marks, every character in its place: a quote belongs to whoever said it.
const own = (text) => text.replace(/"[^"\n]{1,400}"|\u201c[^\u201c\u201d\n]{1,400}\u201d|\u300c[^\u300c\u300d\n]{1,400}\u300d/g, (m) => " ".repeat(m.length));

/** What a machine can see: [{ id, level, why, line, quote }], the serious ones first. "block" must be fixed. */
export function check(text) {
  text = prose(String(text ?? ""));
  const outside = own(text), found = [], allow = new Set((config.allow || []).map((a) => a.toLowerCase()));
  for (const { id, level, why, match } of config.find) {
    for (const m of (level === "block" ? text : outside).matchAll(new RegExp(match, "gim"))) {
      const quote = m[0].trim().replace(/\s+/g, " ");
      if (!allow.has(quote.toLowerCase())) found.push({ id, level: config.strict && level === "fix" ? "block" : level, why, line: text.slice(0, m.index).split("\n").length, quote });
    }
  }
  const lengths = [];
  let run = 0, last;
  text.split("\n").forEach((line, n) => {
    if (/^\s*(#|\||[-*+] |\d+[.)] )/.test(line)) return void ([run, last] = [0]); // headings, tables and lists have a shape of their own
    for (const s of line.split(/(?<=[.!?])\s+|(?<=[。！？])/)) {
      const words = s.match(/[A-Za-z0-9'\u2019]+/g);
      if (!words) continue;
      lengths.push(words.length);
      const word = words[0].toLowerCase();
      run = word === last && word !== "i" ? run + 1 : 1;
      last = word;
      if (run === 3) found.push({ id: "same-start", level: "look", why: "three sentences in a row open with the same word", line: n + 1, quote: words[0] });
    }
  });
  const mean = lengths.reduce((a, b) => a + b, 0) / (lengths.length || 1);
  if (lengths.length >= 10 && Math.sqrt(lengths.reduce((a, b) => a + (b - mean) ** 2, 0) / lengths.length) < 4)
    found.push({ id: "even", level: "look", why: "all sentences are about the same length", line: 1, quote: `${lengths.length} sentences of about ${Math.round(mean)} words` });
  return found.sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || a.line - b.line);
}

/**
 * `ask` for text that people will read: the rules go into the system text, the writer is GPT, and the answer is checked.
 * When something must be fixed it is asked for once more, and the better of the two answers comes back.
 *
 * kind    "post", "article", "blog", "page", "email", "ad" or "script"
 * pick    (data, text) => the texts in the answer that people will read, as a list. Without it, all of the answer
 *         (every string in it, when it is JSON)
 * skip    ids of findings the caller mends by itself, such as "dash", so that no second call is paid for them
 * Returns what `ask` returns, plus `found`: what the check still sees.
 */
export async function askCopy({ kind, pick, skip = [], system, prompt, model = WRITER, ...rest }) {
  const full = [system, rules(kind)].filter(Boolean).join("\n\n");
  const strings = (v) => typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
  const texts = (r) => {
    try { return strings(pick ? pick(r.data, r.text) : rest.json ? r.data : r.text); } catch { return []; } // another shape: the caller deals with it
  };
  const look = (r) => texts(r).flatMap(check).filter((f) => f.level !== "look" && !skip.includes(f.id));
  const first = await ask({ system: full, prompt, model, ...rest });
  first.found = look(first);
  if (!first.found.length) return first;
  const wrong = [...new Set(first.found.map((f) => `- "${f.quote}": ${f.why}`))].slice(0, 20).join("\n");
  const more = `\n\nYou answered this before:\n<answer>\n${first.text}\n</answer>\nGive the same answer in the same format again. Fix only these places in it:\n${wrong}`;
  try {
    const second = await ask({ system: full, prompt: typeof prompt === "string" ? prompt + more : [...prompt, { type: "text", text: more }], model, ...rest });
    second.found = look(second);
    const best = second.found.length < first.found.length && texts(second).length === texts(first).length ? second : first;
    return { ...best, usd: first.usd + second.usd };
  } catch (e) {
    console.warn(`the text was not corrected: ${String(e.message).slice(0, 200)}`); // the first answer can still be used
    return { ...first, usd: first.usd + (e.usd || 0) };
  }
}
