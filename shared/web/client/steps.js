// The lookups several apps need, each with its backups. A step returns the routes for `runFirst`, cheapest or best
// first, and every route of a step answers in the same shape, so an app never sees which provider did the work.
//
//   const { output, usd } = await runFirst(steps.news({ q: "Acme" }), { key, budget });
//
// `null` (or a 404 of the provider) means "looked, found nothing". An answer that cannot be read throws, and the next
// route is asked. maxCost is the price from Monid's inspect (2026-12-29) plus a small margin: Monid refuses a dearer
// call and charges nothing.
//
// Seen for real: anyapi, Anymail Finder's finder, Hunter, Apollo match, LiteScrape's reader, DataForSEO, ScrapeCreators.
// The other answers are read by the names in their documentation, with room for small differences.

import { download, linkIn } from "./files.js";
import { nothing } from "./index.js";

const get = (o, path) => path.split(".").reduce((x, k) => x?.[k], o);
/** The first of these fields that holds something. */
export const first = (o, ...paths) => {
  for (const p of paths) {
    const v = get(o, p);
    if (v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && !v.length)) return v;
  }
  return undefined;
};
/** Stop with this route: its answer has another shape than expected. */
export const unreadable = (o, what) => {
  throw new Error(`answered without ${what}: ${JSON.stringify(o)?.slice(0, 200)}`);
};
/** "https://www.Acme.com/about" → "acme.com" */
export const domainOf = (v) => {
  const s = String(v || "").trim().toLowerCase();
  if (!s) return "";
  try {
    const host = new URL(/^[a-z]+:\/\//.test(s) ? s : `https://${s}`).hostname.replace(/^www\./, "");
    return host.includes(".") ? host : ""; // "n/a" is not a domain
  } catch { return ""; }
};
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ""));
// A list from an answer. Rows without the field that makes them useful mean that the shape has changed.
const list = (rows, make, must) => {
  if (!Array.isArray(rows)) unreadable(rows, "a list");
  const out = rows.map(make).map(clean).filter((r) => r[must]);
  if (rows.length && !out.length) unreadable(rows[0], must);
  return out;
};
const num = (v) => (Number.isFinite(Number(v)) && v !== "" && v !== null && typeof v !== "boolean" ? Number(v) : undefined);
const cost = (usd) => Math.round(usd * 1.15 * 1e6) / 1e6;
const day = (v) => {
  if (v === undefined || v === null) return undefined;
  const d = new Date(typeof v === "number" && v < 1e12 ? v * 1000 : v);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
};
const has = (o) => Object.values(o).some(Boolean);
// DataForSEO sometimes gives Google's own redirect in place of a result's address. Those rows are of no use.
const direct = (rows) => {
  const ok = rows.filter((r) => !/^https?:\/\/(www\.)?google\.[a-z.]+\/(goto|url)\b/.test(r.url));
  if (rows.length && !ok.length) throw new Error("answered with redirect links only");
  return ok;
};

// ---------------------------------------------------------------- web

const LOCATIONS = { us: 2840, gb: 2826, uk: 2826, ca: 2124, au: 2036, de: 2276, fr: 2250, es: 2724, it: 2380, nl: 2528, in: 2356, sg: 2702, hk: 2344, jp: 2392, br: 2076, mx: 2484, ie: 2372, nz: 2554, se: 2752, ch: 2756 };
const seo = (country) => LOCATIONS[String(country).toLowerCase()] || 2840;
const serp = (o, type) => {
  const block = Array.isArray(o) ? o[0] : first(o, "result.0", "tasks.0.result.0") || o;
  if (!block || !("items" in block)) unreadable(o, "items");
  return (block.items || []).flatMap((i) => (i.type === "top_stories" ? i.items || [] : [i])).filter((i) => !type || !i.type || i.type === type);
};

/** Google results → [{ title, url, snippet, domain, position }]. $0.00043 for 10, backup $0.002. */
export function webSearch({ q, num: n = 10, country = "us", language = "en" }) {
  const pages = Math.max(1, Math.ceil(n / 10));
  const row = (r, i) => ({ title: r.title, url: first(r, "url", "link"), snippet: first(r, "description", "snippet"), domain: domainOf(first(r, "url", "link")), position: first(r, "rank_group", "rank", "position") || i + 1 });
  return [
    { provider: "crawl4ai", endpoint: "/web/serp", body: { q, num: pages * 10, country, language }, maxCost: cost(0.00043 * pages), pick: (o) => list(first(o, "rows", "results", "organic") || o?.rows, row, "url").slice(0, n) },
    { provider: "dataforseo", endpoint: "/serp/google-organic", body: { keyword: q, location_code: seo(country), language_code: language, depth: pages * 10 }, maxCost: cost(0.002 * pages), pick: (o) => direct(list(serp(o, "organic"), row, "url")).slice(0, n) },
  ];
}

/** News of a topic → [{ title, url, source, date, snippet }]; `date` is what the provider gives, often "3 days ago" */
export function news({ q, num: n = 10, country = "us", language = "en" }) {
  const pages = Math.max(1, Math.ceil(n / 10));
  const row = (r) => ({ title: r.title, url: first(r, "url", "link"), source: first(r, "source.name", "source", "domain"), date: first(r, "timestamp", "time", "published_at", "published", "date"), snippet: first(r, "snippet", "summary", "description") });
  return [
    { provider: "crawl4ai", endpoint: "/google/news", body: { query: q, limit: n, lang: language, country: country.toUpperCase() }, maxCost: cost(0.00012), pick: (o) => list(o?.rows, row, "url").slice(0, n) },
    { provider: "litescrape", endpoint: "/google/news", query: { q, hl: language, gl: country, limit: n }, maxCost: cost(0.00015), pick: (o) => list(first(o, "articles", "news_results") || o?.articles, row, "url").slice(0, n) },
    { provider: "dataforseo", endpoint: "/serp/google-news", body: { keyword: q, location_code: seo(country), language_code: language, depth: pages * 10 }, maxCost: cost(0.002 * pages), pick: (o) => direct(list(serp(o), row, "url")).slice(0, n) },
  ];
}

/** One page as text → { url, title, description, text } */
export function page(url, { chars = 50_000 } = {}) {
  const full = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  const pick = (o) => {
    if (Number(o?.target_status) >= 400) throw new Error(`the page answered ${o.target_status}`);
    const text = first(o, "content", "markdown", "text");
    if (!text) unreadable(o, "content");
    return clean({ url: first(o, "final_url", "url") || full, title: o.title, description: o.description, text: String(text).slice(0, chars) });
  };
  return [
    { provider: "litescrape", endpoint: "/web/fetch", body: { url: full, retain_images: "none" }, maxCost: cost(0.00015), pick },
    { provider: "keenable", endpoint: "/v1/fetch", query: { url: full, max_chars: chars, live: true }, maxCost: cost(0.001), pick },
  ];
}

/**
 * A picture of a whole page → { url } (a link that expires, so download it right away). Pop-ups and cookie banners are
 * closed where the provider can. $0.00015, backups $0.001 to $0.0048.
 */
export function screenshot(url, { width = 1280 } = {}) {
  const full = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  const pick = (o) => {
    // The page's own address is in the answer too: take the link that is named like a picture or a file.
    const links = [];
    (function walk(v, name) {
      if (typeof v === "string") { if (/^https?:\/\//.test(v) && /screenshot|image|download|file/i.test(name) && v !== full) links.push(v); } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${name}.${k}`);
    })(o, "");
    return links.length ? { url: links[0] } : unreadable(o, "a picture");
  };
  return [
    { provider: "litescrape", endpoint: "/web/screenshot", body: { url: full, full_page: true, remove_overlay: true, viewport: { width, height: 800 }, respond_timing: "visible-content" }, maxCost: cost(0.00015), pick },
    { provider: "mrscraper", endpoint: "/scrape/screenshot", body: { url: full, screenshot: "full", waitUntil: "networkidle2", timeout: 90 }, maxCost: cost(0.001), pick, timeout: 180 },
    { provider: "context.dev", endpoint: "/web/screenshot", query: { directUrl: full, fullScreenshot: true, handleCookiePopup: true, waitForMs: 2000, timeoutMS: 90_000 }, maxCost: cost(0.002), pick },
    { provider: "dataforseo", endpoint: "/onpage/page-screenshot", body: { url: full, full_page_screenshot: true, disable_cookie_popup: true, browser_screen_width: width }, maxCost: cost(0.0048), pick },
  ];
}

/** An answer from the web with its sources → { answer, citations: [{ title, url }] } */
export function answer(question) {
  const blocks = (b) => (b || []).map((x) => first(x, "snippet", "text", "content") || blocks(first(x, "list", "items"))).flat().filter((x) => typeof x === "string").join("\n");
  return [
    { provider: "exa", endpoint: "/answer", body: { query: question }, maxCost: cost(0.005), pick: (o) => (o?.answer ? { answer: String(o.answer), citations: list(o.citations || [], (c) => ({ title: c.title, url: c.url }), "url") } : unreadable(o, "answer")) },
    { provider: "litescrape", endpoint: "/google/ai-mode", query: { q: question.slice(0, 2048) }, maxCost: cost(0.00015), pick: (o) => {
      const text = blocks(o?.text_blocks);
      return text ? { answer: text, citations: list(o.references || [], (c) => ({ title: first(c, "title", "source"), url: first(c, "link", "url") }), "url") } : unreadable(o, "text_blocks");
    } },
  ];
}

/** Places on Google Maps → [{ name, category, website, domain, phone, address, city, region, rating, reviews, url }] */
export function maps({ query, location, limit = 20 }) {
  const row = (r) => ({
    name: first(r, "name", "title"), category: r.category, website: r.website, domain: domainOf(r.website), phone: r.phone, address: r.address, city: r.city,
    region: first(r, "region", "state"), rating: num(r.rating), reviews: num(first(r, "review_count", "reviewCount", "reviews")), url: r.url,
  });
  return [
    { provider: "crawl4ai", endpoint: "/google/maps-places", body: { query, location, limit: Math.min(limit, 100) }, maxCost: cost(0.00013), pick: (o) => list(o?.rows, row, "name").slice(0, limit) },
    { provider: "anyapi", endpoint: "/maps.search", body: { query, location, limit: Math.min(limit, 20), max_cost_usd: 0.0005 }, maxCost: 0.0005, pick: (o) => list(o?.data?.items, row, "name").slice(0, limit) },
  ];
}

// ---------------------------------------------------------------- what people say
// Posts and comments → [{ url, title, text, author, score, date }]. The `sft` tools are free with a daily limit per
// workspace (200 for all of them together), so there is a paid backup behind each one.

const plain = (v) => (typeof v === "string" ? v.replace(/<[^>]+>/g, " ").replace(/&(?:#x27|#39|apos);/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim() : undefined);
const who = (v) => (typeof v === "string" ? v : first(v || {}, "handle", "name", "username", "nickname"));
const said = (rows, at, must = "text") => list(rows, (r) => ({
  url: at || first(r, "url", "permalink"), title: r.title, text: plain(first(r, "text", "body", "content", "content_text", "content_html", "description", "caption.text", "selftext")),
  author: who(first(r, "author", "user", "authorName", "username", "channel")), score: num(first(r, "likes", "score", "ups", "engagement.likes", "like_count", "likeCount", "reactionCount")),
  date: first(r, "postedAt", "published_at", "datePublished", "created_at_iso", "createdUtc", "created_utc", "taken_at", "publishedTime"),
}), must);
const thread = (rows) => (Array.isArray(rows) ? rows.flatMap((c) => [c, ...thread(Array.isArray(c?.replies) ? c.replies : c?.replies?.items || c?.replies?.comments)]) : []).filter((c) => c && typeof c === "object");

/** Reddit posts about a topic, from the past year. Free, backup $0.00188. */
export function redditSearch(q, { num: n = 25 } = {}) {
  const rows = (o) => said(o?.posts, undefined, "title").slice(0, n);
  return [
    { provider: "sft", endpoint: "/free/reddit/search", body: { query: q, sort: "relevance", postedWithin: "this-year", limit: Math.min(n, 25) }, maxCost: 0, pick: rows, weakMiss: true },
    { provider: "scrapecreators", endpoint: "/reddit/search", query: { query: q, sort: "relevance", timeframe: "year", trim: true }, maxCost: cost(0.00188), pick: rows },
  ];
}
/** The comments of one Reddit post, best first. Free, backups from $0.00015. */
export function redditComments(url, { num: n = 25 } = {}) {
  const rows = (o) => said(Array.isArray(o?.comments) ? thread(o.comments) : unreadable(o, "comments"), url).sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, n);
  return [
    { provider: "sft", endpoint: "/free/reddit/comments", body: { post: url, limit: 25 }, maxCost: 0, pick: rows, weakMiss: true },
    { provider: "litescrape", endpoint: "/reddit/post", query: { url: url.split("?")[0], limit: 50 }, maxCost: cost(0.00015), pick: rows, weakMiss: true },
    { provider: "scrapecreators", endpoint: "/reddit/post-comments", query: { url, trim: true, sort: "top" }, maxCost: cost(0.00188), pick: rows },
  ];
}
/** YouTube videos about a topic. Free, backup $0.00188. */
export function youtubeSearch(q, { num: n = 10 } = {}) {
  const rows = (o) => said(o?.videos, undefined, "url").slice(0, n);
  return [
    { provider: "sft", endpoint: "/free/youtube/search", body: { query: q, limit: Math.min(n, 10) }, maxCost: 0, pick: rows, weakMiss: true },
    { provider: "scrapecreators", endpoint: "/youtube/search", query: { query: q, type: "videos" }, maxCost: cost(0.00188), pick: rows },
  ];
}
/** The top comments under one YouTube video. Free, backups $0.00188. A video with its comments off is a 404. */
export function youtubeComments(url, { num: n = 25 } = {}) {
  const rows = (o) => said(o?.comments, url).slice(0, n);
  return [
    { provider: "sft", endpoint: "/free/youtube/comments", body: { video: url, limit: 20 }, maxCost: 0, pick: rows },
    { provider: "scrapecreators", endpoint: "/youtube/video-comments", query: { url, order: "top" }, maxCost: cost(0.00188), pick: rows },
  ];
}
/** Public LinkedIn posts about a topic. $0.0012, backup $0.00188. */
export function linkedinPosts(q, { num: n = 15 } = {}) {
  return [
    { provider: "anyapi", endpoint: "/linkedin.web_search_posts", body: { query: q, datePosted: "last-year", max_cost_usd: 0.0014 }, maxCost: 0.0014, pick: (o) => (o?.found === false ? [] : said(o?.data?.posts).slice(0, n)) },
    { provider: "scrapecreators", endpoint: "/linkedin/search-posts", query: { query: q, date_posted: "last-year" }, maxCost: cost(0.00188), pick: (o) => said(o?.posts).slice(0, n) },
  ];
}
/** Threads posts about a topic. $0.0012, backup $0.00188. */
export function threadsPosts(q, { num: n = 20 } = {}) {
  const link = (rows) => rows?.map?.((p) => ({ ...p, url: p.url || (p.code ? `https://www.threads.net/post/${p.code}` : undefined) }));
  return [
    { provider: "anyapi", endpoint: "/threads.search", body: { query: q, max_cost_usd: 0.0014 }, maxCost: 0.0014, pick: (o) => (o?.found === false ? [] : said(link(o?.data?.posts)).slice(0, n)) },
    { provider: "scrapecreators", endpoint: "/threads/search", query: { query: q, trim: true }, maxCost: cost(0.00188), pick: (o) => said(link(o?.posts)).slice(0, n) },
  ];
}
/** Pages about a topic with their text → [{ url, title, text }]. $0.004, no backup here: use webSearch and page. */
export const webPages = (q, { num: n = 6, chars = 2500, exclude } = {}) => [
  { provider: "exa", endpoint: "/search", body: { query: q, type: "lite", numResults: Math.min(n, 10), ...(exclude?.length && { excludeDomains: exclude }), contents: { text: { maxCharacters: chars } } }, maxCost: cost(0.004), pick: (o) => said(o?.results) },
];

// ---------------------------------------------------------------- companies

const apolloCompany = (o) => {
  const c = o?.organization;
  if (!c?.name) return c === undefined && o && !("organization" in o) ? unreadable(o, "organization") : null;
  return clean({
    name: c.name, domain: domainOf(first(c, "primary_domain", "website_url")), website: c.website_url, linkedin: c.linkedin_url, industry: c.industry, description: c.short_description,
    employees: num(c.estimated_num_employees), founded: num(c.founded_year), city: c.city, state: c.state, country: c.country, phone: first(c, "phone", "primary_phone.number"),
    revenue: num(c.annual_revenue), revenueText: c.annual_revenue_printed, funding: num(c.total_funding), stage: c.latest_funding_stage, technologies: c.technology_names, keywords: c.keywords, apolloId: c.id,
    growth6: percent(c.organization_headcount_six_month_growth), growth12: percent(c.organization_headcount_twelve_month_growth), growth24: percent(c.organization_headcount_twenty_four_month_growth), raw: c,
  });
};
// DataLegion writes everything in small letters and puts some texts in { cleaned }.
const plainText = (v) => (v && typeof v === "object" ? first(v, "display", "cleaned", "raw") : v);
const capital = (v) => { const t = plainText(v); return typeof t === "string" && t === t.toLowerCase() ? t.replace(/(^|[\s-])(?!(?:of|and|the|de|la|du|van|von)\b)\p{L}/gu, (x) => x.toUpperCase()).replace(/^\p{L}/u, (x) => x.toUpperCase()) : t; };
const sentences = (v) => { const t = plainText(v); return typeof t === "string" && t === t.toLowerCase() ? t.replace(/(^|[.!?]\s+)\p{L}/gu, (x) => x.toUpperCase()) : t; };
const datalegionCompany = (o) => {
  if (!Array.isArray(o?.matches)) unreadable(o, "matches");
  const c = o.matches[0]?.company;
  if (!c) return null;
  const place = first(c, "headquarters", "location", "locations.0", "offices.0") || {};
  return clean({
    name: capital(first(c, "name", "display_name")), domain: domainOf(first(c, "domain", "website", "domains.0.domain", "domains.0")), website: c.website,
    linkedin: first(c, "linkedin_url", "social.linkedin", "profiles.linkedin"), industry: first(c, "industry", "industries.0"), description: sentences(first(c, "description", "headline")), size: first(c, "size", "company_size"),
    employees: num(first(c, "employee_count", "employees")), founded: num(first(c, "founded", "founded_year")), city: capital(first(place, "city", "locality")), state: capital(first(place, "state", "region")), country: capital(place.country), raw: c,
  });
};

/**
 * One company → { name, domain, website, linkedin, industry, description, size, employees, founded, city, state, country,
 * phone, revenue, funding, stage, technologies, keywords, apolloId, growth6 / 12 / 24 (headcount, %), raw } with the
 * fields that are known.
 * `full` asks Apollo first: revenue, funding and technologies too, for $0.026 instead of $0.01.
 */
export function company(domain, { full = false } = {}) {
  const d = domainOf(domain);
  const cheap = { provider: "datalegion", endpoint: "/company/enrich/base", body: { domain: d }, maxCost: cost(0.01), pick: datalegionCompany };
  const rich = { provider: "apollo", endpoint: "/organizations/enrich", query: { domain: d }, maxCost: cost(0.026), pick: apolloCompany };
  return full ? [rich, cheap] : [cheap, rich];
}

// "190 Abbott Dr, Wheeling, Illinois 60090, US" → "Illinois"
const stateOf = (address) => {
  const parts = String(address || "").split(",").map((x) => x.trim());
  return parts.length < 3 ? undefined : parts[parts.length - 2].replace(/\s*\d{5}(-\d{4})?$/, "").trim() || undefined;
};
const regions = new Intl.DisplayNames(["en"], { type: "region" });
const countryName = (code) => { try { return code ? regions.of(code) : undefined; } catch { return code; } };
const contextCompany = (c) => {
  const hq = c.headquarters || {}, e = c.employees || {}, last = c.funding?.latest_round;
  return {
    name: c.name, domain: domainOf(c.domain), website: c.domain && `https://${domainOf(c.domain)}`, linkedin: c.socials?.linkedin, industry: c.industries?.[0], keywords: c.industries, description: c.description,
    size: e.min && e.max ? `${e.min}-${e.max}` : e.min ? `${e.min}+` : undefined, employees: num(e.count), founded: num(c.founded_year), city: hq.city, state: hq.region, country: countryName(hq.country_code),
    revenue: num(c.revenue?.max_usd), funding: num(c.funding?.total_usd), stage: c.funding?.stage?.replace(/_/g, " "),
    lastRound: last?.date ? clean({ date: day(last.date), stage: last.type?.replace(/_/g, " "), usd: num(last.amount_usd) }) : undefined,
  };
};
const exaCompany = (r) => {
  const c = r.entities?.[0]?.properties || {}, hq = c.headquarters || {}, money = c.financials || {}, last = money.fundingLatestRound;
  const visits = (c.webTraffic?.history || []).map((h) => h.value);
  const before = visits[Math.max(0, visits.length - 4)], now = visits[visits.length - 1];
  return {
    name: c.name || r.title, domain: domainOf(r.url), website: r.url, description: c.description, employees: num(c.workforce?.total), founded: num(c.foundedYear), city: hq.city, state: stateOf(hq.address), country: hq.country,
    revenue: num(money.revenueAnnual), funding: num(money.fundingTotal), stage: last?.name, lastRound: last?.date ? clean({ date: day(last.date), stage: last.name, usd: num(last.amount) }) : undefined,
    visits: num(c.webTraffic?.visitsMonthly), visitsGrowth: before && now ? Math.round(((now - before) / before) * 100) : undefined,
  };
};
const apolloRow = (c) => ({
  name: c.name, domain: domainOf(first(c, "primary_domain", "domain", "website_url")), website: c.website_url, linkedin: c.linkedin_url, industry: c.industry, keywords: c.keywords, description: c.short_description,
  employees: num(c.estimated_num_employees), founded: num(c.founded_year), city: first(c, "organization_city", "city"), state: first(c, "organization_state", "state"), country: first(c, "organization_country", "country"),
  phone: first(c, "phone", "primary_phone.number"), revenue: num(first(c, "organization_revenue", "annual_revenue")), revenueText: first(c, "organization_revenue_printed", "annual_revenue_printed"), apolloId: first(c, "organization_id", "id"),
  growth6: percent(c.organization_headcount_six_month_growth), growth12: percent(c.organization_headcount_twelve_month_growth), growth24: percent(c.organization_headcount_twenty_four_month_growth),
});
const percent = (v) => (typeof v === "number" ? Math.round(v * 1000) / 10 : undefined); // 0.12 → 12

const contextSearch = (query, { countries = [], min, max, cursor } = {}) => ({
  // A long description finds nothing here, so an empty first page is not trusted.
  provider: "context.dev", endpoint: "/company/search", maxCost: cost(0.004), weakMiss: true,
  body: {
    query: query.slice(0, 500), ...(cursor && { cursor }),
    ...((countries.length || min || max) && { filters: clean({ countries: countries.length ? countries : undefined, employees_min: min, employees_max: max }) }),
  },
  pick: (o) => {
    const companies = list(o?.results, contextCompany, "domain");
    if (!companies.length && !cursor) throw nothing("no company fits this description");
    return { companies, next: o.next_cursor ? { provider: "context.dev", cursor: o.next_cursor } : null };
  },
});

/**
 * Companies by a description in plain English → { companies, next }. A company has the fields of `company()` that are
 * known, and maybe lastRound { date, stage, usd }, visits (a month) and visitsGrowth (% in 3 months, only from Exa).
 *
 * The first source gives 10 a page for $0.004: pass `next` back, with the same question, for more. The backup gives
 * up to `limit` at once ($0.007 for 10, then $0.001 each).
 */
export function findCompanies({ query, countries = [], min, max, limit = 10, next }) {
  const n = Math.min(limit, 100);
  return [
    contextSearch(query, { countries, min, max, cursor: next?.cursor }),
    { provider: "exa", endpoint: "/search", body: { query, type: "auto", category: "company", numResults: n }, maxCost: cost(0.007 + 0.001 * Math.max(0, n - 10)), pick: (o) => ({ companies: list(o?.results, exaCompany, "domain"), next: null }) },
  ];
}

/**
 * Companies by keyword tags, headcount and head office → { companies, next, total }. Apollo gives 100 a page for
 * $0.026; its rows also have apolloId and growth6 / growth12 / growth24 (headcount, %). The backup gives 10 a page for
 * $0.004 and reads the tags and places as words. `sizes` are like "11-50". Pass `next` back for more: when its source
 * is gone by then, the backup starts from its first page, so drop the doubles.
 */
export function filterCompanies({ keywords = [], sizes = [], locations = [], next }) {
  const ranges = sizes.map((s) => s.split("-").map(Number));
  const top = Math.max(...ranges.map((r) => r[1] || Infinity));
  const words = [`${keywords.join(", ") || "All"} companies`, locations.length && `in ${locations.join(" or ")}`].filter(Boolean).join(" ");
  const context = contextSearch(words, { min: ranges.length ? Math.min(...ranges.map((r) => r[0])) : undefined, max: Number.isFinite(top) && top > 0 ? top : undefined, cursor: next?.cursor });
  const page = next?.page || 1;
  const apollo = {
    provider: "apollo", endpoint: "/mixed_companies/search", maxCost: cost(0.026),
    query: { page, per_page: 100, ...(keywords.length && { "q_organization_keyword_tags[]": keywords }), ...(ranges.length && { "organization_num_employees_ranges[]": ranges.map((r) => r.join(",")) }), ...(locations.length && { "organization_locations[]": locations }) },
    pick: (o) => ({ ...apolloCompanies(o), next: page < Math.min(o.pagination?.total_pages || 1, 500) ? { provider: "apollo", page: page + 1 } : null, total: num(o.pagination?.total_entries) }),
  };
  return next?.cursor ? [context, apollo] : [apollo, context];
}
const apolloCompanies = (o) => {
  if (!Array.isArray(o?.organizations) && !Array.isArray(o?.accounts)) unreadable(o, "organizations");
  return { companies: list([...(o.organizations || []), ...(o.accounts || [])], apolloRow, "domain") };
};

/**
 * Which of these companies (up to 500 domains) raised money since a day → [{ domain, date, title, url }]. Apollo names
 * them, without the round: ask `funding()` about each. The backup reads the 100 newest funding stories instead, so it
 * misses many.
 */
export function newlyFunded({ domains, since }) {
  const ours = new Set(domains.map(domainOf).filter(Boolean));
  return [
    { provider: "apollo", endpoint: "/mixed_companies/search", query: { page: 1, per_page: 100, "q_organization_domains_list[]": [...ours], "latest_funding_date_range[min]": since }, maxCost: cost(0.026), pick: (o) => apolloCompanies(o).companies.map((c) => ({ domain: c.domain })).filter((c) => ours.has(c.domain)) },
    { provider: "akta", endpoint: "/v1/news", query: { type_list: ["CM01"], start_date: since, limit: 100, full_text: false, group_articles: true }, maxCost: cost(0.055), pick: (o) => {
      if (!Array.isArray(o?.data)) unreadable(o, "data");
      return o.data.flatMap((a) => (a.company_mentions || []).filter((c) => c.is_primary && ours.has(domainOf(c.website))).map((c) => clean({ domain: domainOf(c.website), date: day(a.published_date), title: a.title, url: a.url })));
    } },
  ];
}

/**
 * Companies that raised money since a day ("2026-12-01"), nobody named in advance →
 * { companies: [{ domain, name, stage, date, usd, country, employees, industry, title, url }], more }. The first source
 * gives 100 a page for $0.026; the backup reads the news ($0.055) and knows the article instead of the round.
 */
export const fundedCompanies = ({ since, countries = [], page = 1 }) => [
  { provider: "apollo", endpoint: "/mixed_companies/search", maxCost: cost(0.026), query: {
    page, per_page: 100, "latest_funding_date_range[min]": since, ...(countries.length && { "organization_locations[]": countries }),
  }, pick: (o) => {
    if (!Array.isArray(o?.organizations) && !Array.isArray(o?.accounts)) unreadable(o, "organizations");
    const companies = list([...(o.organizations || []), ...(o.accounts || [])], (c) => ({ ...apolloRow(c), stage: c.latest_funding_stage, date: day(first(c, "latest_funding_round_date", "latest_funding_date")), usd: num(c.latest_funding_amount) }), "domain");
    return { companies, more: Number(first(o, "pagination.total_pages")) > page };
  } },
  { provider: "akta", endpoint: "/v1/news", maxCost: cost(0.055), query: { type_list: ["CM01"], start_date: since, limit: 100, offset: (page - 1) * 100, full_text: false, group_articles: true }, pick: (o) => {
    if (!Array.isArray(o?.data)) unreadable(o, "data");
    const rows = o.data.flatMap((a) => (a.company_mentions || []).filter((c) => c.is_primary && c.website).map((c) => clean({ domain: domainOf(c.website), name: c.name, date: day(a.published_date), title: a.title, url: a.url })));
    return { companies: [...new Map(rows.map((r) => [r.domain, r])).values()], more: o.data.length === 100 };
  } },
];

/** A LinkedIn company page → { name, description, tagline, industry, employees, size, followers, founded, headquarters, website, url } */
export function linkedinCompany(url) {
  const pick = (o) => {
    const c = first(o, "data", "company", "results.0", "results") || (Array.isArray(o) ? o[0] : o);
    if (!c?.name) unreadable(o, "name");
    const hq = first(c, "headquarters", "location");
    return clean({
      name: c.name, description: c.description, tagline: first(c, "tagline", "slogan"), industry: first(c, "industry", "industries.0.name", "industries.0"), employees: num(first(c, "employeeCount", "employee_count")),
      size: first(c, "size", "employee_count_range"), followers: num(first(c, "followers", "followerCount", "follower_count")), founded: num(first(c, "founded", "founded_year")),
      headquarters: typeof hq === "object" ? Object.values(hq).filter((x) => typeof x === "string").join(", ") : hq, website: c.website, url: first(c, "url") || url,
    });
  };
  return [
    { provider: "scrapecreators", endpoint: "/linkedin/company", query: { url }, maxCost: cost(0.00188), pick },
    { provider: "everyinfra", endpoint: "/linkedin/company_profile", body: { company: url }, maxCost: cost(0.000556), pick },
  ];
}

/** What a site runs → [names] */
export function techStack(domain) {
  const d = domainOf(domain);
  // DataForSEO groups the names in a tree of categories.
  const leaves = (x) => (typeof x === "string" ? [x] : x && typeof x === "object" ? Object.values(x).flatMap(leaves) : []);
  return [
    { provider: "jobspipe", endpoint: "/stack/scan", body: { domain: d }, maxCost: cost(0.0098), pick: (o) => {
      const rows = first(o, "detected", "technologies", "data.technologies", "data");
      if (rows === undefined && !o?.detected && !JSON.stringify(o || "").includes("technologies")) unreadable(o, "technologies");
      return list(rows || [], (t) => ({ name: typeof t === "string" ? t : first(t, "name", "slug") }), "name").map((t) => t.name);
    } },
    { provider: "dataforseo", endpoint: "/domain/domain-technologies", body: { target: d }, maxCost: cost(0.012), pick: (o) => {
      const r = Array.isArray(o) ? o[0] : first(o, "result.0", "items.0") || o;
      if (!r || !("technologies" in r)) unreadable(o, "technologies");
      return [...new Set(leaves(r.technologies))];
    } },
  ];
}

/** Funding rounds, newest first → [{ date, stage, usd, investors: [names], valuation, url }] */
export function funding(domain) {
  const d = domainOf(domain);
  const name = (i) => (typeof i === "string" ? i : i?.name);
  const newest = (rows) => rows.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  return [
    { provider: "anyapi", endpoint: "/company_enrichment.aviato_funding_rounds", body: { domain: d }, maxCost: cost(0.012), pick: (o) => {
      if (o?.found === false) return null;
      const rows = o?.data?.fundingRounds;
      if (!Array.isArray(rows)) unreadable(o, "fundingRounds");
      return newest(rows.map((r) => clean({
        date: day(r.announcedUtc ?? r.announcedOn), stage: first(r, "stage", "name"), usd: num(r.amountUsd), valuation: num(r.valuationUsd),
        investors: [...new Set([r.leadCompanyInvestors, r.companyInvestors, r.personInvestors].flat().map(name).filter(Boolean))],
      })));
    } },
    { provider: "fundable", endpoint: "/company/deals", query: { domain: d, page_size: 5 }, maxCost: 0.3, pick: (o) => {
      const rows = first(o, "data.deals", "deals", "data") ?? (Array.isArray(o) ? o : undefined);
      if (!Array.isArray(rows)) return JSON.stringify(o || "").includes("total_count") ? [] : unreadable(o, "deals");
      return newest(rows.map((r) => clean({ date: day(r.date), stage: first(r, "round_type", "type"), usd: num(first(r, "total_round_raised", "amount")), valuation: num(r.valuation), investors: (r.investors || []).map(name).filter(Boolean), url: first(r, "articles.0.url", "source_articles.0.url") })));
    } },
  ];
}

/** How a site does on Google → { keywords, traffic, trafficValue, top3, top10 } or, from the backup, { visits, rank } */
export function siteTraffic(domain) {
  const d = domainOf(domain);
  return [
    { provider: "dataforseo", endpoint: "/labs/domain-rank-overview", body: { target: d, location_code: 2840, language_code: "en", limit: 1 }, maxCost: cost(0.01212), pick: (o) => {
      const items = serp(o);
      if (!items.length) return null;
      const m = items[0].metrics?.organic || unreadable(o, "metrics.organic");
      return clean({ keywords: num(m.count), traffic: Math.round(num(m.etv) || 0), trafficValue: Math.round(num(m.estimated_paid_traffic_cost) || 0), top3: (m.pos_1 || 0) + (m.pos_2_3 || 0), top10: (m.pos_1 || 0) + (m.pos_2_3 || 0) + (m.pos_4_10 || 0) });
    } },
    { provider: "everyinfra", endpoint: "/similarweb/search", body: { keyword: d, limit: 1 }, maxCost: cost(0.001389), pick: (o) => {
      const r = Array.isArray(o) ? o[0] : first(o, "results.0", "data.0", "items.0", "results", "data") || o;
      if (!r || !has({ a: r.monthly_visits, b: r.global_rank })) unreadable(o, "monthly_visits");
      return clean({ visits: num(r.monthly_visits), rank: num(r.global_rank) });
    } },
  ];
}

// Clay's answer has the number of openings and, somewhere beside it, a list of some of them.
function clayJobs(o) {
  const lists = (x) => (Array.isArray(x) ? [x] : x && typeof x === "object" ? Object.values(x).flatMap(lists) : []);
  const title = (r) => first(r, "title", "Title", "Job Title", "job_title", "name");
  const rows = lists(o).find((l) => l.some((r) => r && typeof r === "object" && title(r)));
  if (rows) return rows.map((r) => clean({ title: title(r), url: first(r, "url", "URL", "Url", "Job URL", "link"), city: first(r, "location", "Location", "city") })).filter((r) => r.title);
  return /job.?openings|openings/i.test(Object.keys(o || {}).concat(Object.keys(o?.data || {}), Object.keys(o?.result || {})).join()) ? [] : unreadable(o, "job openings");
}

/** Visits a month, from every channel → { visits, organic }. `organic: true` is the backup's: visits from Google alone. */
export const siteVisits = (domain) => [
  { provider: "everyinfra", endpoint: "/similarweb/site_traffic", body: { keyword: domainOf(domain) }, maxCost: cost(0.000639), pick: (o) => {
    const r = Array.isArray(o) ? o[0] : first(o, "results.0", "data.0", "items.0", "results", "data") || o;
    if (!r || !("monthly_visit_count" in r)) unreadable(o, "monthly_visit_count");
    return r.monthly_visit_count === null ? null : { visits: num(r.monthly_visit_count) };
  } },
  { ...siteTraffic(domain)[0], pick: (o) => { const t = siteTraffic(domain)[0].pick(o); return t && { visits: t.traffic, organic: true }; } },
];

/** An Instagram account → { username, name, followers, following, posts, verified, private, business, category, website } */
export function instagramProfile(handle) {
  const pick = (o) => {
    const u = first(o, "data.user", "user", "data", "profile", "results") || (Array.isArray(o) ? o[0] : o);
    const followers = first(u, "edge_followed_by.count", "follower_count", "followers_count", "followersCount", "followers");
    if (followers === undefined) unreadable(o, "followers");
    return clean({
      username: first(u, "username") || handle, name: first(u, "full_name", "fullName", "display_name"), followers: num(followers), following: num(first(u, "edge_follow.count", "following_count", "followsCount", "following")),
      posts: num(first(u, "edge_owner_to_timeline_media.count", "media_count", "post_count", "postsCount", "posts_count")), verified: first(u, "is_verified", "verified"), private: first(u, "is_private", "private"),
      business: first(u, "is_business_account", "is_business"), category: first(u, "category_name", "category", "business_category_name"), website: first(u, "external_url", "externalUrl", "website"),
    });
  };
  return [
    { provider: "everyinfra", endpoint: "/instagram/profile", body: { username: handle, with_recent_posts: false }, maxCost: cost(0.000556), pick },
    { provider: "scrapecreators", endpoint: "/instagram/profile", query: { handle, trim: true }, maxCost: cost(0.00188), pick },
  ];
}

/** Open jobs of a company → [{ title, url, city, region, date }] */
export function jobs({ domain, days = 45, titles = [], limit = 10 }) {
  const row = (r) => ({ title: first(r, "title", "job_title"), url: first(r, "url", "source_url", "apply_url", "final_url"), city: first(r, "city", "locations.0.city"), region: first(r, "state", "region", "locations.0.region"), date: day(first(r, "posted_at", "date_posted", "last_seen_at")) });
  return [
    { provider: "jobspipe", endpoint: "/jobs/search", body: { company_domain_or: [domainOf(domain)], posted_at_max_age_days: days, limit, ...(titles.length && { job_title_or: titles }) }, maxCost: cost(0.00196 * limit), pick: (o) => list(first(o, "data", "jobs", "results") ?? (o?.metadata ? [] : o?.data), row, "title") },
    // Knows no titles or dates in the question, so the titles are matched here.
    { provider: "clay", endpoint: "/enrichment/company-job-openings", body: { "Company Domain": domainOf(domain) }, maxCost: cost(0.032), pick: (o) => {
      const rows = clayJobs(o);
      const want = titles.map((t) => t.toLowerCase());
      return (rows || []).filter((r) => !want.length || want.some((t) => r.title.toLowerCase().includes(t))).slice(0, limit);
    } },
  ];
}
/** The same from Apollo, which needs its own company id ($0.026). A backup for `jobs`, or the first choice without a domain. */
export const apolloJobs = (id) => [{
  provider: "apollo", endpoint: "/organizations/{organization_id}/job_postings", path: { organization_id: id }, query: { per_page: 50 }, maxCost: cost(0.026),
  pick: (o) => list(first(o, "organization_job_postings") || o?.organization_job_postings, (r) => ({ title: r.title, url: r.url, city: r.city, region: r.state, date: day(first(r, "posted_at", "last_seen_at")) }), "title"),
}];

// ---------------------------------------------------------------- people

const person = (r) => {
  const name = first(r, "full_name", "fullName", "name") || [first(r, "first_name", "firstName"), first(r, "last_name", "lastName")].filter(Boolean).join(" ");
  const job = first(r, "current_job", "currentPosition.0", "job_history.0", "experience.0", "positions.0", "work_history.0") || {};
  const words = String(name || "").split(/\s+/);
  const place = first(r, "location", "location_name", "country");
  return {
    name, firstName: first(r, "first_name", "firstName") || words[0], lastName: first(r, "last_name", "lastName") || words.slice(1).join(" "),
    title: first(r, "title", "job_title", "jobTitle", "current_title", "headline") || first(job, "title", "position"), seniority: [first(r, "seniority", "job_title_levels", "seniority_level", "levels")].flat().filter(Boolean).join(", "),
    linkedin: link(first(r, "linkedin_url", "linkedinUrl", "linkedin", "profile_url", "profileUrl")),
    company: first(r, "company_name", "companyName", "job_company_name", "employer.name", "company.name", "current_employer") || first(job, "company_name", "companyName", "company.name", "company"),
    domain: domainOf(first(r, "company_domain", "companyDomain", "company_website", "job_company_website", "employer.website", "employer.domain", "company.website", "company.domain") || first(job, "company_website", "company.website", "company.domain")),
    industry: first(r, "company_industry", "job_company_industry", "employer.industry", "company.industry", "industry"), companySize: first(r, "company_size", "job_company_size", "employer.headcount", "employer.size", "company.size", "company_headcount"),
    location: typeof place === "object" ? first(place, "name", "country") : place,
    started: month(first(r, "job_start_date", "current_job_start_date", "started_at") ?? first(job, "start_date", "startDate", "started_at", "starts_at")),
  };
};
// "2026-03-01", "2026-03", "Mar 2026" or { year, month } → "2026-03". A year alone says too little.
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const month = (v) => {
  if (v && typeof v === "object") {
    const m = Number(v.month) || MONTHS.indexOf(String(v.month || "").slice(0, 3).toLowerCase()) + 1;
    return v.year && m ? `${v.year}-${String(m).padStart(2, "0")}` : month(v.text ?? v.date);
  }
  const text = String(v ?? ""), iso = /^(\d{4})-(\d{2})/.exec(text), words = /([a-z]{3})[a-z]*\.?\s+(\d{4})/i.exec(text);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const m = words ? MONTHS.indexOf(words[1].toLowerCase()) + 1 : 0;
  return m ? `${words[2]}-${String(m).padStart(2, "0")}` : undefined;
};
const link = (u) => (u ? (/^https?:/.test(u) ? u : `https://${String(u).replace(/^\/+/, "")}`) : undefined);
const people = (o) => list(first(o, "profiles", "people", "results", "data.people", "data.profiles", "data.data", "data", "contacts") ?? (["profiles", "people", "results", "data"].some((k) => Array.isArray(o?.[k])) ? [] : undefined), person, "name");
export const LEVELS = ["cxo", "director", "entry", "manager", "owner", "partner", "senior", "training", "unpaid", "vp"];

/**
 * People by employer, title, level and country, without email addresses →
 * [{ name, firstName, lastName, title, seniority, linkedin, company, domain, industry, companySize, location, started }]
 *
 * `started` is the month they started this job ("2026-03"), when known; `startedWithin` keeps those of the last n
 * months, so that a sweep for new hires pays only for new hires. domains and titles are lists; `levels` are from LEVELS; `countries` are full names ("United States"); `sizes` like
 * "11-50"; `about` is anything else, in plain English. Billed per person returned ($0.0019, backup $0.002).
 */
export function findPeople({ domains = [], titles = [], levels = [], countries = [], sizes = [], about = "", startedWithin, limit = 10 }) {
  const size = Math.min(limit, 100);
  const sites = domains.map(domainOf).filter(Boolean);
  const filters = {
    ...(titles.length && { job_title: titles }), ...(levels.length && { job_title_levels: levels }), ...(countries.length && { location_country: countries.map((c) => c.toLowerCase()) }),
    ...(sizes.length && { job_company_size: sizes }), ...(sites.length && { job_company_website: sites.map((value) => ({ status: "include", value })) }),
    ...(startedWithin && { job_start_date: startedWithin }),
  };
  const sentence = [
    titles.length ? titles.join(" or ") : levels.length ? `${levels.join(" or ")} level people` : "People", about,
    sites.length && `working at ${sites.join(" or ")}`, countries.length && `in ${countries.join(" or ")}`, sizes.length && `at companies with ${sizes.join(" or ")} employees`,
    startedWithin && `who started this job in the last ${startedWithin} months`,
  ].filter(Boolean).join(" ");
  // A title is matched as a whole there, so "Head of Marketing" misses "Head of Marketing EMEA". Nobody found is free,
  // and then the same words are looked for inside the titles.
  const { job_title: exact, ...rest } = filters;
  const whole = exact && { pick: (o) => { const found = people(o); if (!found.length) throw nothing("nobody has exactly this title"); return found; }, weakMiss: true };
  const ask = (body, label) => ({ provider: "fuseai", endpoint: "/people/search", label, body: { ...body, size }, maxCost: cost(0.001875 * size), pick: people });
  return [
    ...(about || !has(filters) ? [] : [{ ...ask({ filters }, "filters"), ...whole }, ...(exact ? [ask({ filters: { ...rest, keywords: exact.slice(0, 50) } }, "inside titles")] : [])]),
    ask({ query: sentence.slice(0, 2000) }, "words"),
    ...(sites.length === 1 && !startedWithin ? [{
      provider: "outbound.dev", endpoint: "/companies/people", body: { company: { domain: sites[0] }, limit: Math.min(size, 25), ...(levels.length && { filters: { job_title_levels: levels } }) },
      maxCost: cost(0.002 * Math.min(size, 25)), pick: (o) => (o?.status === "not_found" ? [] : people(o).map((p) => ({ ...p, company: p.company || o.company?.name, domain: p.domain || sites[0] }))),
    }] : []),
  ];
}

/**
 * The same from Apollo, free, but the last names are masked and there are no links →
 * [{ apolloId, firstName, lastName, title, company }]. EMAIL.apollo reveals one person by `apolloId`.
 */
export const previewPeople = ({ domains = [], titles = [], countries = [], limit = 25 }) => [{
  provider: "apollo", endpoint: "/mixed_people/api_search", maxCost: 0,
  query: {
    per_page: Math.min(limit, 100), page: 1, ...(titles.length && { "person_titles[]": titles }), ...(countries.length && { "person_locations[]": countries }),
    ...(domains.length && { "q_organization_domains_list[]": domains.map(domainOf).filter(Boolean) }),
  },
  pick: (o) => list(o?.people, (r) => ({ apolloId: r.id, firstName: r.first_name, lastName: r.last_name_obfuscated, title: r.title, company: r.organization?.name }), "apolloId"),
}];

/** A LinkedIn profile → { firstName, lastName, headline, about, location, followers, title, company, companyLinkedin, started, url, raw } */
export function linkedinProfile(url) {
  const pick = (o) => {
    if (o?.found === false) return null;
    const p = o?.data;
    if (!p?.firstName) unreadable(o, "data.firstName");
    const job = p.currentPosition?.[0] || p.experience?.[0] || {};
    return clean({
      firstName: p.firstName, lastName: p.lastName, headline: p.headline, about: p.about, location: first(p, "location.linkedinText", "location.text", "location"), followers: num(p.followerCount),
      title: first(job, "position", "title"), company: job.companyName, companyLinkedin: job.companyLinkedinUrl, started: month(first(job, "startDate", "start_date", "started_at")), url: p.linkedinUrl || url, raw: p,
    });
  };
  // The cheap source does not know every profile, so its "not found" is checked with a better one.
  return [["auto", 0.002, true], ["harvestapi", 0.0046], ["apify", 0.005]].map(([label, maxCost, weakMiss]) => ({
    provider: "anyapi", endpoint: "/linkedin.profile", label, maxCost, pick, ...(weakMiss && { weakMiss }),
    body: { url, ...(label === "auto" ? { max_cost_usd: maxCost } : { route: label }) },
  }));
}

const ANYMAIL = { valid: "ok", risky: "unknown", invalid: "invalid" };
const HUNTER = { valid: "ok", accept_all: "catch_all", unknown: "unknown", webmail: "unknown", invalid: "invalid", disposable: "disposable" };
const word = (status, words) => words[status] || unreadable(status, "a known status");

/** Does an address work? → "ok", "catch_all", "unknown", "invalid" or "disposable" */
export const verifyEmail = (email) => [
  { provider: "anymailfinder", endpoint: "/verify-email", body: { email }, maxCost: cost(0.0039), pick: (o) => word(o?.email_status, ANYMAIL) },
  { provider: "hunterio", endpoint: "/email-verifier", query: { email }, maxCost: cost(0.01225), pick: (o) => word(o?.data?.status, HUNTER) },
];

/**
 * Finders of a work email, by name. Give firstName + lastName (or name) with domain (best) or company, or linkedin.
 * Each returns a route, or null when it cannot use what is known, and answers
 * { email, status, title, company, domain, linkedin } or null. `status` is only there when the provider checked the
 * address: "ok" needs no second check, anything else does.
 */
export const EMAIL = {
  // $0.0195 for an address it finds and checks itself; a miss is free.
  anymailfinder: (p) => {
    const by = named(p) ? { first_name: p.firstName, last_name: p.lastName, ...(p.domain ? { domain: domainOf(p.domain) } : { company_name: p.company }) } : p.linkedin && { linkedin_url: p.linkedin };
    return by && { provider: "anymailfinder", endpoint: "/find-email/person", body: by, maxCost: cost(0.0195), pick: (o) => {
      if (!o || !("email_status" in o)) unreadable(o, "email_status");
      const email = first(o, "valid_email", "email");
      return email ? clean({ email, status: o.email_status === "valid" ? "ok" : "unknown", title: o.person_job_title, company: o.person_company_name, linkedin: o.person_linkedin_url }) : null;
    } };
  },
  // $0.01, a miss is free.
  datalegion: (p) => (named(p) ? { provider: "datalegion", endpoint: "/person/work-email", body: { first_name: p.firstName, last_name: p.lastName, company: p.company || domainOf(p.domain) }, maxCost: cost(0.01), pick: (o) => {
    if (!Array.isArray(o?.matches)) unreadable(o, "matches");
    const m = o.matches[0]?.person;
    const email = m && first(m, "work_email.address", "work_email", "emails.0.address");
    return typeof email === "string" ? clean({ email, title: m.job_title, company: m.company_name, linkedin: m.linkedin_url }) : null;
  } } : null),
  // $0.02 when it finds one.
  outbound: (p) => outbound("email", p, 0.02, (o) => {
    if (!o || !["emails", "found", "primary_email"].some((k) => k in o)) unreadable(o, "emails");
    const e = first(o, "found.email", "found.address", "found.value", "primary_email", "emails.0.email", "emails.0.address", "emails.0.value", "emails.0");
    const status = first(o, "found.status", "emails.0.status", "emails.0.validation");
    return typeof e === "string" && e.includes("@") ? clean({ email: e, status: status === "valid" ? "ok" : status === "catch-all" ? "catch_all" : undefined }) : null;
  }),
  // $0.0245, charged per call. Only with a domain: from a company name it can pick another company and still say "valid".
  hunter: (p) => (named(p) && p.domain ? { provider: "hunterio", endpoint: "/email-finder", query: { first_name: p.firstName, last_name: p.lastName, domain: domainOf(p.domain) }, maxCost: cost(0.0245), pick: (o) => {
    if (!o?.data) unreadable(o, "data");
    const d = o.data;
    return d.email ? clean({ email: d.email, status: HUNTER[d.verification?.status], title: d.position, company: d.company, domain: d.domain, linkedin: d.linkedin_url }) : null;
  } } : null),
  // $0.026. Also gives the person's title and employer.
  apollo: (p) => {
    const by = p.apolloId ? { id: p.apolloId } : p.linkedin ? { linkedin_url: p.linkedin } : named(p) ? { first_name: p.firstName, last_name: p.lastName, ...(p.domain ? { domain: domainOf(p.domain) } : { organization_name: p.company }) } : null;
    return by && { provider: "apollo", endpoint: "/people/match", query: by, maxCost: cost(0.026), pick: (o) => {
      if (!o || !("person" in o)) unreadable(o, "person");
      const m = o.person;
      return m?.email && !/not_unlocked/.test(m.email) ? clean({ email: m.email, status: m.email_status === "verified" ? "ok" : undefined, name: m.name, title: m.title, company: m.organization?.name, domain: m.organization?.primary_domain, linkedin: m.linkedin_url }) : null;
    } };
  },
};
const named = (p) => Boolean(p.firstName && p.lastName && (p.domain || p.company));
function outbound(what, p, usd, pick) {
  const by = p.linkedin ? { linkedinUrl: p.linkedin } : named(p) ? { firstName: p.firstName, lastName: p.lastName, ...(p.domain && { companyDomain: domainOf(p.domain) }), ...(p.company && { companyName: p.company }) } : null;
  return by && { provider: "outbound.dev", endpoint: `/people/enrich/${what}`, body: { ...by, providers: "package" }, maxCost: cost(usd), pick };
}

/** Finders in the order to ask them, cheapest useful first. The ones that cannot use what is known are left out. */
export const findEmail = (p, order = ["anymailfinder", "datalegion", "outbound", "hunter", "apollo"]) => order.map((n) => EMAIL[n](p)).filter(Boolean);

/** A phone number → { phone, status } or null. By linkedin, or by name with domain or company. $0.05 found, backup $0.084 a call. */
export function findPhone(p) {
  const name = p.name || [p.firstName, p.lastName].filter(Boolean).join(" ");
  const by = p.linkedin ? { linkedinUrl: p.linkedin } : name && p.domain ? { domain: domainOf(p.domain), fullName: name } : null;
  return [
    outbound("phone", p, 0.05, (o) => {
      if (!o || !["phones", "found", "primary_phone"].some((k) => k in o)) unreadable(o, "phones");
      const n = first(o, "found.phone", "found.number", "found.value", "primary_phone", "phones.0.phone", "phones.0.number", "phones.0.value", "phones.0");
      return typeof n === "string" && /\d{5}/.test(n.replace(/\D/g, "")) ? clean({ phone: n, status: first(o, "found.status", "phones.0.status") }) : null;
    }),
    by && { provider: "anyapi", endpoint: "/mobile_phone.ai_ark", body: { ...by, max_cost_usd: 0.084 }, maxCost: cost(0.084), pick: (o) => (o?.found === false ? null : o?.data ? (first(o.data, "phone", "phones.0") ? { phone: first(o.data, "phone", "phones.0") } : null) : unreadable(o, "data")) },
  ].filter(Boolean);
}

// ---------------------------------------------------------------- speech
const OPUS_LANGUAGES = ["en", "de", "es", "fr", "id", "it", "ja", "ko", "pt", "ru", "zh"];

// Fish Audio times every word but leaves the punctuation out. It is in the text of the turns, so it is put back.
function punctuated(words, turns) {
  const text = (turns || []).map((t) => t.text).join(" "), low = text.toLowerCase();
  let at = 0;
  return words.map((w) => {
    const i = low.indexOf(w.word.toLowerCase(), at);
    if (i < 0 || i - at > 60) return w;
    at = i + w.word.length;
    const mark = /^[^\s\p{L}\p{N}[<]+/u.exec(text.slice(at))?.[0] || "";
    at += mark.length;
    return { ...w, word: w.word + mark };
  });
}

/**
 * Speech in a recording, word by word → { words: [{ word, start, end, speaker }], seconds, language }. Times are in
 * seconds. `url` is a link the providers can fetch (`share()` in @app/client/files makes one), `seconds` the length of
 * the recording. A quiet recording has no words, which is an answer.
 *
 * language   two letters, or left out to have it detected.
 * speakers   tell the speakers apart. Left out for a recording of one person.
 * fillers    keep "um", "uh" and false starts, for someone who is going to cut them (English).
 * Prices of 2026-12-29, for an hour: Fish Audio $0.06 (at most an hour), OpusClip $0.10, ElevenLabs $0.22.
 */
export function transcribe({ url, seconds, language, speakers = false, fillers = false }) {
  const hours = Math.max(seconds, 60) / 3600, minutes = Math.max(1, Math.ceil(seconds / 60));
  const read = (rows, language) => {
    const words = rows.filter((w) => !w.type || w.type === "word").map((w) => ({ word: String(first(w, "word", "text") ?? "").trim(), start: num(w.start), end: num(w.end), speaker: first(w, "speaker_id", "speaker") })).filter((w) => w.word);
    if (words.length && words.every((w) => w.start === undefined)) unreadable(rows[0], "word times");
    return { words: words.map(clean), seconds, language };
  };
  // A long answer comes as a link to a file.
  const full = async (o) => (!o?.words && linkIn(o) ? JSON.parse((await download(linkIn(o))).toString("utf8")) : o);
  const fish = seconds <= 3600 && {
    provider: "fishaudio", endpoint: "/speech-to-text", maxCost: cost(0.06), timeout: 900, // the hold is a whole hour, the bill the real length
    body: { audio_url: url, ignore_timestamps: false, tag_audio_events: false, ...(language && { language }) },
    pick: (o) => {
      if (!Array.isArray(o?.segments)) unreadable(o, "segments");
      if (!o.segments.length && /[\p{L}\p{N}]/u.test(String(o.text || "").replace(/<\|[^>]*>/g, ""))) throw new Error("answered without word times");
      const got = read(o.segments, o.language_code || language);
      const turns = (o.speaker_turns || []).filter((t) => t.speaker);
      if (speakers) for (const w of got.words) w.speaker = (turns.find((t) => w.start >= t.start - 0.05 && w.start < t.end + 0.05) || turns[0])?.speaker;
      return { ...got, words: punctuated(got.words, turns) };
    },
  };
  const labels = speakers && seconds <= 900; // OpusClip tells speakers apart in 15 minutes at most
  const opus = OPUS_LANGUAGES.includes(language) && {
    provider: "opusclip", endpoint: "/speech-to-text", maxCost: cost(0.1 * hours * (labels ? 1.2 : 1)), timeout: 1800,
    body: {
      audio_url: url, model: "opusclip/steno-v1-flash", language, timestamp_granularities: ["word"], expected_duration_minutes: minutes,
      ...(labels && { diarize: true }), ...(fillers && language === "en" && { keep_fillers: true }),
    },
    pick: async (o) => { const all = await full(o); return Array.isArray(all?.words) ? read(all.words, all.language_code || language) : unreadable(all, "words"); },
  };
  const eleven = {
    provider: "elevenlabs", endpoint: "/v1/speech-to-text", maxCost: cost(0.22 * Math.max(hours, minutes / 60)), timeout: 1800,
    body: { audio_url: url, diarize: speakers, tag_audio_events: false, timestamps_granularity: "word", expected_duration_minutes: minutes, ...(language && { language_code: language }) },
    pick: async (o) => { const all = await full(o); return Array.isArray(all?.words) ? read(all.words, all.language_code || language) : unreadable(all, "words"); },
  };
  const order = speakers && !labels ? [fish, eleven, opus] : fillers && language === "en" ? [opus, fish, eleven] : [fish, opus, eleven];
  return order.filter(Boolean);
}
