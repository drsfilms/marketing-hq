// Prompts from real search demand. "best X for Y" keywords are what buyers type into Google and,
// in longer form, into ChatGPT. Google AI Overview and AI Mode answer the keyword itself.
//   1. A model: 4-6 category seeds ("lead generation software") + ~40 "best X for Y" combos built
//      from the industries / roles the product serves ("best leads for cleaning business")
//   2. Keyword suggestions for each seed and for "best <seed> for" (every real search that
//      contains that phrase = the real "for Y" endings, with volume), plus volume for the combos
//      (only some of them are known)
//   3. Keep commercial keywords with volume, then the model picks the ones a buyer of THIS product
//      would type, one per cluster, with a topic
import { keywordMetrics, keywordSuggestions } from "@app/client/seo";
import { maybe, write } from "./tools.mjs";
import { cleanDomain } from "./analyze.mjs";

const LANG = { DE: "de", FR: "fr", ES: "es", NL: "nl", IT: "it", BR: "pt", MX: "es" };
export const COMMERCIAL = /\b(best|top|vs|versus|alternatives?|compare|comparison|reviews?|software|tools?|platforms?|apps?|services?|agency|agencies|compan(y|ies)|providers?|vendors?|solutions?|for)\b/i;

function row(kd, source) {
  if (!kd || !kd.keyword) return null;
  const ki = kd.keyword_info || {}, props = kd.keyword_properties || {}, si = kd.search_intent_info || {};
  return { keyword: String(kd.keyword).toLowerCase().trim(), volume: ki.search_volume ?? null, cpc: ki.cpc ?? null, kd: props.keyword_difficulty ?? null, intent: si.main_intent || null, source };
}

const STOP = new Set(["best", "top", "the", "a", "an", "of", "in", "to", "and", "&"]);
export const cluster = (k) => k.toLowerCase().replace(/\be[- ]commerce\b/g, "ecommerce").replace(/\bsmall businesses\b/g, "small business").split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w)).map((w) => w.replace(/(ies)$/, "y").replace(/([^s])s$/, "$1")).sort().join(" ");

export async function researchKeywords(b, input, ctx, progress = () => {}) {
  const country = String(b.country || "US").toUpperCase();
  const market = { country, language: LANG[country] || "en" };
  const want = Math.max(5, Math.min(Number(input.count) || 25, 60));
  const topics = (input.topics || []).filter(Boolean);
  progress("seeds + best-X-for-Y ideas");
  const plan = await write(ctx, "keyword ideas",
`Business: ${b.name} (${b.domain})
About: ${b.about || "(infer from the domain)"}
${input.seeds && input.seeds.length ? `Seed terms from the user: ${input.seeds.join(", ")}` : ""}
${input.audiences && input.audiences.length ? `Who it serves: ${input.audiences.join(", ")}` : ""}
${topics.length ? `Topics: ${topics.join(", ")}` : ""}

1. "seeds": 4-6 short Google head terms (1-3 words) for the CATEGORY this business sells in, the way buyers search it (e.g. "lead generation software", "b2b leads", "sales prospecting tool"). No brand names.
2. "combos": 40 "best X for Y" Google searches: X = what it sells (or the outcome, e.g. "leads", "crm", "marketing agency"), Y = a specific industry, business type or role it serves (e.g. "best leads for cleaning business", "best crm for roofing companies"). Real searches people type, short, lowercase.
Return JSON only: {"seeds":[...],"combos":[...]}`, { json: true });
  const seeds = [...new Set([...(input.seeds || []), ...(input.onlySeeds && (input.seeds || []).length ? [] : (plan.seeds || []).slice(0, 6))].map((s) => String(s).toLowerCase().trim()).filter(Boolean))].slice(0, 8);
  const combos = [...new Set((plan.combos || []).map((s) => String(s).toLowerCase().trim()).filter((s) => s.length > 6))].slice(0, 60);

  progress(`search volumes: ${seeds.length} seeds + ${combos.length} combos`);
  const sugg = (keyword) => maybe(ctx, "keyword suggestions", keywordSuggestions({ keyword, ...market, limit: 100 }), { ttlDays: 30 });
  const [seedRes, bestRes, combo] = await Promise.all([
    Promise.all(seeds.map(sugg)),
    Promise.all(seeds.map((s) => sugg(`best ${s.replace(/^best /, "").replace(/ for$/, "")} for`))),
    combos.length ? maybe(ctx, "keyword metrics", keywordMetrics({ keywords: combos, ...market }), { ttlDays: 30 }) : null,
  ]);
  const rows = new Map();
  const add = (r) => { if (!r) return; const cur = rows.get(r.keyword); if (!cur || (r.volume || 0) > (cur.volume || 0)) rows.set(r.keyword, cur ? { ...r, source: cur.source } : r); };
  for (const r of seedRes) for (const it of r?.items || []) add(row(it, "suggestions"));
  for (const r of bestRes) for (const it of r?.items || []) add(row(it, "best-x-for-y"));
  for (const it of combo?.items || []) add(row(it, "best-x-for-y"));
  // Search volume of the seeds themselves is shown, but a 1-2 word head term is not a prompt.
  const brandTerms = [cleanDomain(b.domain).split(".")[0], String(b.name).toLowerCase(), ...(b.aliases || []).map((a) => a.toLowerCase())].filter((t) => t && t.length > 2);
  const cands = [...rows.values()]
    .filter((r) => (r.volume || 0) >= (input.minVolume == null || input.minVolume === "" ? 10 : Number(input.minVolume)))
    .filter((r) => r.keyword.split(" ").length >= 3)
    .filter((r) => COMMERCIAL.test(r.keyword) || ["commercial", "transactional"].includes(r.intent))
    .filter((r) => !brandTerms.some((t) => r.keyword.includes(t)))
    .sort((x, y) => (y.volume || 0) - (x.volume || 0));
  // One keyword per cluster: same words after dropping best/top and plurals, in any order.
  const seen = new Set(), dedup = [];
  for (const r of cands) { const k = cluster(r.keyword); if (seen.has(k)) continue; seen.add(k); dedup.push(r); }
  // "for Y" keywords first, so the long tail is not crowded out by head terms.
  const forY = dedup.filter((r) => / for /.test(r.keyword)), rest = dedup.filter((r) => !/ for /.test(r.keyword));
  cands.length = 0;
  cands.push(...forY.slice(0, 150), ...rest.slice(0, 250 - Math.min(150, forY.length)));
  cands.sort((x, y) => (y.volume || 0) - (x.volume || 0));
  if (!cands.length) return { seeds, combos: combos.length, candidates: [], picked: 0 };
  const topicRule = topics.length
    ? `topic: one of ${topics.map((t) => `"${t}"`).join(", ")} (use "Other" only if none fits)`
    : "topic: one of at most 6 short buying topics (2-4 words) shared across the picks; never one topic per keyword";

  progress(`picking from ${cands.length} keywords`);
  const pick = await write(ctx, "picking keywords",
`Business: ${b.name} (${b.domain}) — ${b.about}
Competitors: ${(b.competitors || []).map((c) => c.name).join(", ") || "(unknown)"}
${topics.length ? `Existing topics: ${topics.join(", ")}` : ""}

Google keywords with monthly searches:
${cands.map((r, i) => `${i}. ${r.keyword} | ${r.volume}`).join("\n")}

Pick up to ${want} that a potential BUYER of this business would search while choosing a product or service like it. At least half should be "best X for Y" / "X for Y" keywords when enough fit; also "X alternatives", "X vs Y", "X software". Keep one keyword per cluster. Skip jobs, salaries, courses, free/DIY, definitions, and products this business does not compete with.
For each pick give ${topicRule}, and an intent: commercial | comparison | problem | informational.
Return JSON only: {"picks":[{"i":<index>,"topic":"...","intent":"..."}]}`, { json: true, maxTokens: 8000 });
  const picked = new Map((pick.picks || []).filter((p) => cands[Number(p.i)]).slice(0, want).map((p) => [Number(p.i), p]));
  const candidates = cands.map((r, i) => ({ ...r, pick: picked.has(i), topic: (picked.get(i) || {}).topic || "", intent: (picked.get(i) || {}).intent || (r.intent === "commercial" ? "commercial" : "") }));
  return { seeds, combos: combos.length, country, candidates, picked: picked.size };
}
