// Search data for the SEO and ads apps: Google results, Maps, keywords, rankings, backlinks, and what AI assistants answer.
// Every function gives a list of routes for `runFirst` or `lookup`.
//
// The keyword and backlink reports keep DataForSEO's own field names. Their backup is Ahrefs, which bills by the row and is
// 50 to 100 times dearer, so a backup answer holds the first rows only and says so: { items, total_count, partial: "Ahrefs" }.
import { CallError, llm, nothing } from "./index.js";
import { domainOf, first, techStack, unreadable } from "./steps.js";

const cost = (usd) => Math.round(usd * 1.15 * 1e6) / 1e6;
const today = () => new Date().toISOString().slice(0, 10);
const host = (u) => domainOf(u);

const LOCATIONS = {
  us: 2840, gb: 2826, ca: 2124, au: 2036, de: 2276, fr: 2250, es: 2724, it: 2380, nl: 2528, in: 2356, sg: 2702, hk: 2344, jp: 2392, br: 2076, mx: 2484,
  ie: 2372, nz: 2554, se: 2752, ch: 2756, at: 2040, be: 2056, dk: 2208, no: 2578, fi: 2246, pl: 2616, pt: 2620, za: 2710, ae: 2784, kr: 2410, id: 2360,
};
/** Google's and DataForSEO's codes of a country: { location, gl }. Unknown countries count as the United States. */
export const market = (country = "us") => {
  const c = String(country).toLowerCase().replace(/^uk$/, "gb");
  return LOCATIONS[c] ? { location: LOCATIONS[c], gl: c } : { location: LOCATIONS.us, gl: "us" };
};
const place = ({ country, language = "en" }) => ({ location_code: market(country).location, language_code: language });

// ---------------------------------------------------------------- DataForSEO, with Ahrefs behind it

// The answer is a list with one report in it. A report without the field `must` is not one.
const report = (o, must = "items") => {
  const r = Array.isArray(o) ? o[0] : first(o, "tasks.0.result.0", "result.0") || o;
  if (r === undefined || r === null) throw nothing();
  if (typeof r !== "object" || !(must in r)) unreadable(o, must);
  return r;
};
const dfs = (endpoint, body, usd, { must, ...o } = {}) => ({ provider: "dataforseo", endpoint, body: tidy(body), maxCost: cost(usd), pick: (x) => report(x, must), ...o });
const labs = (name, body, rows) => dfs(`/labs/${name}`, body, 0.012 + 0.00012 * rows);
const links = (name, body, rows, o) => dfs(`/backlinks/${name}`, body, 0.024 + 0.000036 * rows, o);
const tidy = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

// `list` names the field with the rows; `row` turns one into DataForSEO's shape.
const ahrefs = (endpoint, query, { usd, rows = 1, list, row, body }) => ({
  provider: "ahrefs", endpoint, ...(body ? { body } : { query: tidy(query) }), maxCost: cost(usd * rows),
  pick: (o) => {
    const got = first(o, list, `data.${list}`);
    if (got === undefined) unreadable(o, list);
    if (!Array.isArray(got)) return { ...row(got), partial: "Ahrefs" };
    return { items: got.map(row), total_count: got.length, partial: "Ahrefs" };
  },
});
const FEW = 25;
const cents = (v) => (v === undefined || v === null ? null : v / 100); // Ahrefs counts money in cents
const intent = (k) => {
  const i = k.intents || k;
  const yes = (n) => i[n] || i[`is_${n}`];
  return ["transactional", "commercial", "informational", "navigational"].find(yes) || null;
};
const keywordData = (k) => ({
  keyword: k.keyword,
  keyword_info: { search_volume: k.volume ?? null, cpc: cents(k.cpc), competition: null, monthly_searches: [] },
  keyword_properties: { keyword_difficulty: k.difficulty ?? k.keyword_difficulty ?? null },
  search_intent_info: { main_intent: intent(k) },
  serp_info: { serp_item_types: (k.serp_features || []).map((f) => (/^ai_overview/.test(f) ? "ai_overview" : f)) },
});

/** Keywords a domain ranks for, highest volume first. $0.012 + $0.00012 a keyword; up to 1,000 a call. */
export const rankedKeywords = ({ domain, limit = 1000, offset = 0, ...m }) => [
  labs("ranked-keywords", { target: domain, ...place(m), limit, offset, order_by: ["keyword_data.keyword_info.search_volume,desc"] }, limit),
  ...(offset ? [] : [ahrefs("/site-explorer/organic-keywords", { target: domain, date: today(), country: market(m.country).gl, limit: Math.min(FEW, limit), order_by: "volume:desc" }, {
    usd: 0.01548, rows: Math.min(FEW, limit), list: "keywords",
    row: (k) => ({ keyword_data: keywordData(k), ranked_serp_element: { serp_item: { rank_group: k.best_position, url: k.best_position_url, etv: k.sum_traffic, rank_changes: { previous_rank_absolute: k.best_position_prev ?? null } } } }),
  })]),
];

/** How many keywords a domain ranks for and what traffic they bring. $0.012 */
export const domainOverview = ({ domain, ...m }) => [
  labs("domain-rank-overview", { target: domain, ...place(m) }, 1),
  ahrefs("/site-explorer/metrics", { target: domain, date: today(), country: market(m.country).gl }, {
    usd: 0.02838, list: "metrics",
    row: (x) => ({ items: [{ metrics: {
      organic: { count: x.org_keywords, etv: x.org_traffic, estimated_paid_traffic_cost: cents(x.org_cost), pos_2_3: x.org_keywords_1_3 },
      paid: { count: x.paid_keywords, etv: x.paid_traffic },
    } }] }),
  }),
];

/** Domains that rank for the same keywords. $0.012 + $0.00012 each */
export const searchCompetitors = ({ domain, limit = 40, ...m }) => [
  labs("competitors-domain", { target: domain, ...place(m), limit }, limit),
  ahrefs("/site-explorer/organic-competitors", { target: domain, date: today(), country: market(m.country).gl, limit: 10 }, {
    usd: 0.00903, rows: 10, list: "competitors",
    row: (c) => ({ domain: c.competitor_domain, intersections: c.keywords_common, avg_position: null, full_domain_metrics: { organic: { count: c.keywords_competitor, etv: c.traffic } } }),
  }),
];

/** A domain's pages by search traffic. $0.012 + $0.00012 a page */
export const topPages = ({ domain, limit = 300, ...m }) => [
  labs("relevant-pages", { target: domain, ...place(m), limit, order_by: ["metrics.organic.etv,desc"] }, limit),
  ahrefs("/site-explorer/top-pages", { target: domain, date: today(), country: market(m.country).gl, limit: Math.min(FEW, limit), order_by: "sum_traffic:desc" }, {
    usd: 0.014835, rows: Math.min(FEW, limit), list: "pages",
    row: (p) => ({ page_address: p.url, metrics: { organic: { count: p.keywords, etv: p.sum_traffic, estimated_paid_traffic_cost: cents(p.value) } } }),
  }),
];

const terms = (endpoint, keyword, limit, m) => ahrefs(`/keywords-explorer/${endpoint}`, { country: market(m.country).gl, keywords: [keyword], limit: Math.min(FEW, limit), order_by: "volume:desc" }, {
  usd: 0.01419, rows: Math.min(FEW, limit), list: "keywords", row: keywordData,
});
/** Keywords of the same category as a seed. $0.012 + $0.00012 a keyword */
export const keywordIdeas = ({ keyword, limit = 300, ...m }) => [labs("keyword-ideas", { keywords: [keyword], ...place(m), limit }, limit), terms("related-terms", keyword, limit, m)];
/** Keywords that contain a seed. $0.012 + $0.00012 a keyword */
export const keywordSuggestions = ({ keyword, limit = 300, ...m }) => [
  labs("keyword-suggestions", { keyword, ...place(m), limit, order_by: ["keyword_info.search_volume,desc"] }, limit), terms("matching-terms", keyword, limit, m),
];
/** Google's "related searches" of a seed, two steps deep: rows of { keyword_data }. $0.012 + $0.00012 a keyword. No backup: `keywordIdeas` covers it. */
export const relatedKeywords = ({ keyword, limit = 300, depth = 2, ...m }) => [labs("related-keywords", { keyword, ...place(m), depth, limit }, limit)];
/** Volume, difficulty, CPC and intent of up to 700 keywords. $0.012 + $0.00012 a keyword */
export const keywordMetrics = ({ keywords, ...m }) => [
  labs("keyword-overview", { keywords: keywords.slice(0, 700), ...place(m), include_serp_info: true }, Math.min(700, keywords.length)),
  ahrefs("/keywords-explorer/overview", { country: market(m.country).gl, keywords: keywords.slice(0, 20) }, { usd: 0.02709, rows: Math.min(20, keywords.length), list: "keywords", row: keywordData }),
];
/** Domains that rank for a list of up to 200 keywords. $0.012 + $0.00012 each */
export const keywordCompetitors = ({ keywords, limit = 100, ...m }) => [labs("serp-competitors", { keywords: keywords.slice(0, 200), ...place(m), limit }, limit)];

/** Totals of a domain's or a page's backlinks. $0.024 */
export const backlinkSummary = (target) => [
  links("summary", { target }, 1, { must: "referring_domains" }),
  ahrefs("/site-explorer/backlinks-stats", { target, date: today(), mode: /^https?:/.test(target) ? "exact" : undefined }, { usd: 0.00774, list: "metrics", row: (x) => ({ target, backlinks: x.live, referring_domains: x.live_refdomains }) }),
];
const LIVE = JSON.stringify({ field: "last_seen", is: "is_null" }); // Ahrefs lists lost links too
/** Live backlinks, strongest first. $0.024 + $0.000036 a link */
export const backlinks = ({ target, limit = 1000, dofollow = false, all = false }) => [
  links("backlinks", { target, limit, mode: all ? "as_is" : "one_per_domain", order_by: ["rank,desc"], backlinks_status_type: "live", filters: dofollow ? ["dofollow", "=", true] : undefined }, limit),
  ahrefs("/site-explorer/all-backlinks", { target, limit: Math.min(FEW * 2, limit), where: LIVE, order_by: "domain_rating_source:desc" }, {
    usd: 0.00645, rows: Math.min(FEW * 2, limit), list: "backlinks",
    row: (b) => ({ url_from: b.url_from, domain_from: host(b.url_from), page_from_title: b.title, url_to: b.url_to, anchor: b.anchor, dofollow: b.is_dofollow ?? !b.is_nofollow, domain_from_rank: b.domain_rating_source, first_seen: b.first_seen, last_seen: b.last_seen, item_type: b.link_type }),
  }),
];
/** Domains that link to a target, strongest first. $0.024 + $0.000036 a domain */
export const referringDomains = ({ target, limit = 1000 }) => [
  links("referring-domains", { target, limit, order_by: ["rank,desc"] }, limit),
  ahrefs("/site-explorer/refdomains", { target, limit: Math.min(FEW * 2, limit), where: LIVE, order_by: "domain_rating:desc" }, {
    usd: 0.00387, rows: Math.min(FEW * 2, limit), list: "refdomains",
    row: (d) => ({ domain: d.domain, rank: d.domain_rating, backlinks: d.links_to_target, first_seen: d.first_seen, lost_date: d.last_seen, referring_pages: d.links_to_target, referring_pages_nofollow: d.dofollow_links ? 0 : d.links_to_target }),
  }),
];
/** Link texts. $0.024 + $0.000036 each */
export const anchors = ({ target, limit = 300 }) => [
  links("anchors", { target, limit, order_by: ["backlinks,desc"] }, limit),
  ahrefs("/site-explorer/anchors", { target, limit: Math.min(FEW, limit), where: LIVE, order_by: "refdomains:desc" }, {
    usd: 0.005805, rows: Math.min(FEW, limit), list: "anchors", row: (a) => ({ anchor: a.anchor, backlinks: a.links_to_target, referring_domains: a.refdomains, rank: a.top_domain_rating, first_seen: a.first_seen }),
  }),
];
/** A domain's most linked pages. $0.024 + $0.000036 a page */
export const linkedPages = ({ target, limit = 300 }) => [
  links("domain-pages-summary", { target, limit, order_by: ["referring_domains,desc"] }, limit),
  ahrefs("/site-explorer/pages-by-backlinks", { target, limit: Math.min(FEW, limit), order_by: "refdomains_target:desc" }, {
    usd: 0.00516, rows: Math.min(FEW, limit), list: "pages", row: (p) => ({ url: p.url_to, backlinks: p.links_to_target, referring_domains: p.refdomains_target, first_seen: p.first_seen_link }),
  }),
];
/** A domain's backlink totals, month by month. $0.024 + $0.000036 a month. No backup. */
export const backlinkHistory = ({ target, since }) => [links("history", { target, date_from: since }, 60)];
/** Links won and lost, month by month. $0.024 + $0.000036 a month. No backup. */
export const newAndLost = ({ target, since }) => [links("timeseries-new-lost", { target, date_from: since, date_to: today(), group_range: "month" }, 60)];
/** Domains that link to every one of `targets` and to none of `except`: rows of { domain_intersection: { "1": {…} } }. No backup. */
export const sharedLinks = ({ targets, except = [], limit = 1000 }) => [
  links("domain-intersection", { targets: Object.fromEntries(targets.map((t, i) => [String(i + 1), t])), exclude_targets: except, limit, order_by: ["1.rank,desc"] }, limit),
];
/** Referring domains of up to 1,000 pages or domains at once. $0.024 + $0.000036 each */
export const referringCounts = (targets) => [
  links("bulk-referring-domains", { targets }, targets.length),
  ahrefs("/batch-analysis/batch-analysis", null, {
    body: { targets: targets.slice(0, 20).map((url) => ({ url, mode: /^https?:/.test(url) ? "exact" : "subdomains" })) }, usd: 0.013545, rows: Math.min(20, targets.length), list: "targets",
    row: (t) => ({ target: t.url, referring_domains: t.refdomains, referring_main_domains: t.refdomains, referring_domains_nofollow: t.refdomains_nofollow || 0 }),
  }),
];

/** What a site runs on, by group → { title, description, technologies: { group: { kind: ["Shopify"] } } }. $0.012, backup $0.0098 */
export const technologies = (domain) => [
  dfs("/domain/domain-technologies", { target: domain }, 0.012, { must: "technologies" }),
  { ...techStack(domain).find((r) => r.provider === "jobspipe"), pick: (o) => ({ technologies: { found: { all: (o?.technologies || unreadable(o, "technologies")).map((t) => t.name || t) } } }) },
];

/** A Lighthouse report of one page, in Lighthouse's own shape. $0.005 */
export const lighthouse = (url, { mobile = true } = {}) => [dfs("/onpage/lighthouse", { url, for_mobile: mobile }, 0.005, { timeout: 240, must: "categories" })];

const entity = (target) => (domainOf(target) ? { domain: domainOf(target) } : { keyword: String(target).trim().toLowerCase() });
/** Questions that AI Overviews ("google") or ChatGPT ("chat_gpt") already answered about a domain or a keyword. $0.10 + $0.001 a row */
export const aiMentions = ({ target, platform, limit = 50, ...m }) => [dfs("/ai/mentions-search", { target: [entity(target)], platform, ...place(m), limit, order_by: ["ai_search_volume,desc"] }, 0.1 + 0.001 * limit)];
/** Totals of the same, by platform, source and brand. $0.10 + $0.001 a row */
export const aiMentionTotals = ({ target, ...m }) => [dfs("/ai/mentions-target-metrics", { target: [entity(target)], ...place(m) }, 0.12, { must: "total" })];
/** Pages that AI answers about it cite most. $0.10 + $0.001 a row */
export const aiMentionPages = ({ target, limit = 50, ...m }) => [dfs("/ai/mentions-top-pages", { target: [entity(target)], ...place(m), limit }, 0.1 + 0.001 * limit)];

// ---------------------------------------------------------------- Google

const real = (u) => u && !/^https?:\/\/(www\.)?google\.[a-z.]+\/(goto|url|aclk)/.test(u);
const cites = (rows) => (rows || []).map((r) => ({ url: first(r, "link", "url"), title: first(r, "title", "label", "source") })).filter((r) => real(r.url));

/**
 * One page (ten results) of Google → { organic: [{ position, title, url, domain, snippet, date }], questions, related, aio,
 * features }. Positions count from the first result of page 1. `aio` is the AI Overview when Google shows one with
 * the results, or null. $0.00015, backups $0.00043 and $0.015.
 */
export function searchPage({ q, page = 1, country, language = "en", location }) {
  const { gl } = market(country);
  const read = (o) => {
    const rows = first(o, "organic_results", "rows", "results", "organic");
    if (!Array.isArray(rows)) {
      if (o?.search_metadata || o?.search_information) return { organic: [], questions: [], related: [], aio: null, features: [] };
      unreadable(o, "organic results");
    }
    const organic = rows.map((r, i) => ({
      position: (page - 1) * 10 + (Number(r.position) || i + 1), title: r.title || "", url: first(r, "link", "url"), domain: host(first(r, "link", "url")), snippet: r.snippet || r.description || "", date: r.date || null,
    })).filter((r) => real(r.url));
    if (rows.length && !organic.length) unreadable(rows[0], "a link");
    return {
      organic, questions: (o.related_questions || []).map((x) => x.question).filter(Boolean), related: (o.related_searches || []).map((x) => x.query).filter(Boolean),
      aio: overview(o.ai_overview), features: Object.entries(FEATURES).filter(([k]) => (Array.isArray(o[k]) ? o[k].length : o[k])).map(([, v]) => v),
    };
  };
  const start = (page - 1) * 10;
  return [
    { provider: "litescrape", endpoint: "/google/search", query: tidy({ q, gl, hl: language, start, location }), maxCost: cost(0.00015), pick: read, timeout: 60 },
    ...(page === 1 && !location ? [{ provider: "crawl4ai", endpoint: "/web/serp", body: { q, num: 10, country: gl, language }, maxCost: cost(0.00043), pick: read }] : []),
    { provider: "serpapi", endpoint: "/google/search", query: tidy({ q, gl, hl: language, start, location }), maxCost: cost(0.015), pick: read },
  ];
}
const FEATURES = {
  organic_results: "organic", ai_overview: "ai_overview", related_questions: "people_also_ask", local_results: "local_pack", shopping_results: "shopping", inline_videos: "video", short_videos: "short_videos",
  inline_images: "images", news_results: "top_stories", top_stories: "top_stories", answer_box: "featured_snippet", knowledge_graph: "knowledge_graph", discussions_and_forums: "discussions_and_forums", ads: "paid",
};
const words = (blocks) => (blocks || []).flatMap((b) => [b.title, first(b, "snippet", "text", "content"), ...[words(first(b, "list", "items")), words(b.text_blocks)]]).filter((x) => typeof x === "string" && x).join("\n");
const overview = (a) => {
  if (!a) return null;
  const text = words(a.text_blocks) || a.markdown || a.text || "";
  return text || a.references?.length ? { text, citations: cites(a.references) } : null;
};

/** Google's AI Overview for a search → { text, citations } with an empty text when Google shows none. $0.00015, backups to $0.0046 */
export function aiOverview({ q, country, language = "en" }) {
  const { gl } = market(country);
  const none = { text: "", citations: [] };
  return [
    { provider: "litescrape", endpoint: "/google/ai-overview", query: { q, gl, hl: language }, maxCost: cost(0.00015), timeout: 60, pick: (o) => (o?.search_metadata || o?.ai_overview ? overview(o.ai_overview) || none : unreadable(o, "ai_overview")) },
    { provider: "dataforseo", endpoint: "/serp/google-organic", body: { keyword: q, ...place({ country, language }), depth: 10, load_async_ai_overview: true }, maxCost: cost(0.004), pick: (o) => {
      const a = (report(o).items || []).find((i) => i.type === "ai_overview");
      return a ? { text: a.markdown || words(a.items), citations: cites(a.references) } : none;
    } },
  ];
}

/** What Google suggests while typing → ["…"]. $0.00015, backups $0.00045 to $0.015 */
export const autocomplete = ({ q, country, language = "en" }) => {
  const pick = (o) => {
    const rows = first(o, "suggestions", "data.suggestions", "data.items");
    if (!Array.isArray(rows)) unreadable(o, "suggestions");
    return rows.map((s) => (typeof s === "string" ? s : first(s, "value", "suggestion", "text", "query"))).filter(Boolean);
  };
  const query = { q: q.slice(0, 100), gl: market(country).gl, hl: language };
  return [
    { provider: "litescrape", endpoint: "/google/autocomplete", query, maxCost: cost(0.00015), pick, timeout: 60 },
    { provider: "dataforseo", endpoint: "/serp/google-autocomplete", body: { keyword: query.q, ...place({ country, language }) }, maxCost: cost(0.002), pick: (o) => pick({ suggestions: report(o).items }) },
    { provider: "serpapi", endpoint: "/google/autocomplete", query, maxCost: cost(0.015), pick },
  ];
};

/**
 * Google Maps results in their own order → [{ title, placeId, cid, lat, lng, address, rating, reviews, type, website }].
 * `lat` and `lng` are where the searcher stands; without them Google decides. $0.00015, backups $0.0023 and $0.015
 */
export function mapsNear({ q, lat, lng, zoom = 14, country, language = "en" }) {
  const at = lat === undefined ? undefined : `${Number(lat).toFixed(6)},${Number(lng).toFixed(6)}`;
  const { gl } = market(country);
  const row = (p) => tidy({
    title: p.title, placeId: p.place_id, cid: first(p, "data_cid", "cid") && String(first(p, "data_cid", "cid")), lat: first(p, "gps_coordinates.latitude", "latitude"), lng: first(p, "gps_coordinates.longitude", "longitude"),
    address: p.address, rating: first(p, "rating.value", "rating"), reviews: first(p, "rating.votes_count", "reviews"), type: first(p, "category", "type"), website: first(p, "website", "url", "domain"),
  });
  const pick = (o) => {
    const rows = o?.local_results || (o?.place_results && [o.place_results].flat());
    if (!Array.isArray(rows)) return o?.search_metadata || o?.search_information ? [] : unreadable(o, "local_results");
    return rows.filter((p) => !p.sponsored).map(row);
  };
  const query = tidy({ q, type: "search", ll: at && `@${at},${zoom}z`, gl, hl: language });
  return [
    { provider: "litescrape", endpoint: "/google/maps", query, maxCost: cost(0.00015), pick, timeout: 60 },
    { provider: "dataforseo", endpoint: "/serp/google-maps", body: tidy({ keyword: q, ...(at ? { location_coordinate: `${at},${zoom}z`, language_code: language } : place({ country, language })), depth: 20 }), maxCost: cost(0.002), pick: (o) => (report(o).items || []).filter((i) => i.type === "maps_search").map(row) },
    { provider: "serpapi", endpoint: "/google/maps", query, maxCost: cost(0.015), pick },
  ];
}

// ---------------------------------------------------------------- what AI assistants answer

const said = (text, citations, queries, model) => {
  if (!String(text || "").trim()) throw new Error("answered without text");
  const clean = (u) => { try { const x = new URL(u); x.searchParams.delete("utm_source"); return x.toString(); } catch { return u; } };
  const seen = new Map();
  for (const c of citations || []) if (c.url && !seen.has(clean(c.url))) seen.set(clean(c.url), { url: clean(c.url), title: c.title || "" });
  return tidy({ text: String(text), citations: [...seen.values()], queries: queries || [], model: model || undefined });
};
const cloro = (endpoint, prompt, country, include = {}) => ({
  provider: "cloro", endpoint, body: { prompt: prompt.slice(0, 10_000), country: market(country).gl.toUpperCase(), include: { markdown: true, ...include } }, maxCost: 0.01, timeout: 240,
  pick: (o) => {
    const r = o?.result || o?.data?.result || o;
    // ChatGPT also lists pages it only looked at; a page the answer links has footnote: false.
    const cited = (r?.sources || []).filter((s) => s.footnote !== true);
    return said(first(r || {}, "markdown", "text"), cites(cited.length ? cited : r?.sources), r?.searchQueries);
  },
});
const any = (endpoint, body) => ({
  provider: "anyapi", endpoint, body, maxCost: body.max_cost_usd, timeout: 240,
  pick: (o) => said(first(o, "data.answerMarkdown", "data.answer"), o?.data?.citations, o?.data?.searchQueries),
});
// DataForSEO's direct model answers: { items: [{ type: "message", sections: [{ text, annotations: [{ title, url }] }] }] }
const direct = (engine, prompt, more) => ({
  provider: "dataforseo", endpoint: `/ai/${engine}-response`, body: { user_prompt: prompt.slice(0, 4000), max_output_tokens: 1024, ...more }, maxCost: 0.1, timeout: 240,
  pick: (o) => {
    const r = report(o), parts = (r.items || []).filter((i) => i.type !== "reasoning").flatMap((i) => i.sections || []);
    return said(parts.map((p) => p.text).filter(Boolean).join("\n"), cites(parts.flatMap((p) => p.annotations || [])), r.fan_out_queries, r.model_name);
  },
});
const page = (endpoint, prompt, m, more) => ({
  provider: "dataforseo", endpoint, body: { keyword: prompt.slice(0, 700), ...place(m), ...more }, maxCost: cost(0.004), timeout: 240,
  pick: (o) => {
    const r = report(o, "items"), items = r.items || [];
    const a = items.find((i) => i.type === "ai_overview") || {};
    return said(r.markdown || a.markdown || items.map((i) => i.markdown || i.text).filter(Boolean).join("\n"), cites([...(r.sources || []), ...(a.references || []), ...items.flatMap((i) => i.references || i.sources || [])]), r.fan_out_queries);
  },
});
// Claude and GPT themselves, with their own web search, through AI Gateway. A search costs $0.01 on top of the tokens.
const claudeSearches = (prompt, country) => ({
  provider: "gateway", endpoint: "claude", maxCost: 0.06,
  send: async () => {
    const tool = tidy({ type: "web_search_20250305", name: "web_search", max_uses: 3, user_location: country && { type: "approximate", country: market(country).gl.toUpperCase() } });
    const r = await llm({ model: "anthropic/claude-haiku-5.5", max_tokens: 4000, messages: [{ role: "user", content: prompt }], tools: [tool] }, { api: "messages" });
    return { output: r, usd: r.usd + 0.01 * (r.usage?.server_tool_use?.web_search_requests || 0) };
  },
  pick: (o) => {
    const text = (o.content || []).filter((b) => b.type === "text");
    return said(text.map((b) => b.text).join(""), cites(text.flatMap((b) => b.citations || [])), undefined, o.model);
  },
});
const gptSearches = (prompt, country) => ({
  provider: "gateway", endpoint: "gpt", maxCost: 0.06,
  send: async () => {
    const tool = { type: "web_search_preview", user_location: { type: "approximate", country: market(country).gl.toUpperCase() } };
    const r = await llm({ model: "openai/gpt-6-luna", max_output_tokens: 4000, input: prompt, tools: [tool] }, { api: "responses" });
    return { output: r, usd: r.usd + 0.01 * (r.output || []).filter((x) => x.type === "web_search_call").length };
  },
  pick: (o) => {
    const text = (o.output || []).filter((x) => x.type === "message").flatMap((x) => x.content || []).filter((c) => c.type === "output_text");
    const queries = (o.output || []).filter((x) => x.type === "web_search_call").flatMap((x) => x.action?.queries || x.action?.query || []);
    return said(text.map((c) => c.text).join("\n"), cites(text.flatMap((c) => c.annotations || [])), queries, o.model);
  },
});

/** The assistants `askAssistant` knows. */
export const ASSISTANTS = [
  { id: "chatgpt", name: "ChatGPT", usd: 0.0015 }, { id: "perplexity", name: "Perplexity", usd: 0.0025 }, { id: "gemini", name: "Gemini", usd: 0.0016 },
  { id: "claude", name: "Claude", usd: 0.02 }, { id: "aio", name: "Google AI Overview", usd: 0.00015 }, { id: "aimode", name: "Google AI Mode", usd: 0.00015 }, { id: "copilot", name: "Copilot", usd: 0.002 },
];

/**
 * What an AI assistant tells a person who asks it `prompt` → { text, citations: [{ url, title }], queries }. The first
 * route of each reads the public app, where its answers differ from the bare model's. Ask again with another `key` for
 * another answer. "aio" gives an empty text when Google shows no AI Overview.
 */
export function askAssistant(id, prompt, m = {}) {
  const { country, language = "en" } = m;
  const google = { q: prompt.slice(0, 2048), gl: market(country).gl, hl: language };
  switch (id) {
    case "chatgpt": return [
      any("/chatgpt.search", { prompt, country: google.gl.toUpperCase(), max_cost_usd: 0.005 }),
      cloro("/chatgpt/ask", prompt, country, { searchQueries: true }),
      page("/ai/chatgpt-search", prompt, m, { force_web_search: true }),
    ];
    case "perplexity": return [any("/perplexity.search", { prompt: prompt.slice(0, 2000), max_cost_usd: 0.005 }), direct("perplexity", prompt, { model_name: "sonar" })];
    case "gemini": return [cloro("/gemini/ask", prompt, country), page("/ai/gemini-search", prompt, m)];
    case "claude": return [direct("claude", prompt, { model_name: "claude-haiku-5-5", web_search: true }), claudeSearches(prompt, country)];
    case "copilot": return [
      cloro("/copilot/ask", prompt, country),
      { provider: "serpapi", endpoint: "/bing/copilot", query: { q: google.q }, maxCost: cost(0.015), timeout: 180, pick: (o) => said([o?.header, words(o?.text_blocks)].filter(Boolean).join("\n"), cites(o?.references)) },
    ];
    case "aimode": return [
      { provider: "litescrape", endpoint: "/google/ai-mode", query: google, maxCost: cost(0.00015), timeout: 60, pick: (o) => said(words(o?.text_blocks) || o?.markdown, cites(o?.references)) },
      cloro("/google/ai-mode", prompt, country),
      page("/serp/google-ai-mode", prompt, m),
    ];
    case "aio": return aiOverview({ q: google.q, country, language });
    default: throw new CallError(`unknown assistant: ${id}`);
  }
}

/**
 * What the bare model says over its API with web search on, to compare with its public app: `maker` is "openai" or
 * "google". The same answer shape as `askAssistant`. About $0.012 for GPT and $0.02 for Gemini, mostly the searches.
 */
export function askModel(maker, prompt, { country } = {}) {
  const where = { web_search: true, web_search_country_iso_code: market(country).gl.toUpperCase() };
  switch (maker) {
    case "openai": return [gptSearches(prompt, country), direct("chatgpt", prompt, { model_name: "gpt-6-luna", ...where })];
    // Gemini has no web search on AI Gateway, so its backup is another Gemini model.
    case "google": return ["gemini-3.8-flash", "gemini-3.6-flash"].map((model_name) => direct("gemini", prompt, { model_name, web_search: true }));
    default: throw new CallError(`unknown model maker: ${maker}`);
  }
}
