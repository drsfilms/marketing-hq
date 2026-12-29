// Search Console + GA4, straight from Google's own APIs. Free. Needs GOOGLE_CREDENTIALS (see AGENTS.md).
import { analyticsProperties, analyticsReport, connected, searchAnalytics, searchSites } from "@app/client/google";
import { cleanDomain } from "./seo.mjs";

const cache = new Map();
export const forget = () => cache.clear(); // for tests
async function cached(key, ms, fn) {
  const c = cache.get(key);
  if (c && Date.now() - c.at < ms) return c.v;
  const v = await fn();
  cache.set(key, { at: Date.now(), v });
  return v;
}

/** Every Search Console site and GA4 property the Google login can read. `errors` names a part Google refused. */
export async function sources() {
  if (!connected()) return { connected: false, gsc: [], ga4: [], errors: [] };
  return cached("sources", 10 * 60_000, async () => {
    const errors = [];
    const part = (name, p) => p.catch((e) => { errors.push(`${name}: ${e.message}`); return []; });
    const [sites, ga4] = await Promise.all([part("Search Console", searchSites()), part("Google Analytics", analyticsProperties())]);
    return { connected: true, gsc: sites.map((site) => ({ site })), ga4, errors };
  });
}

// Best Search Console site + GA4 property for a domain.
export async function detect(domain) {
  const d = cleanDomain(domain);
  const s = await sources();
  const siteOf = (x) => cleanDomain(String(x.site).replace(/^sc-domain:/, ""));
  const same = s.gsc.filter((x) => siteOf(x) === d);
  // A domain property holds every subdomain and protocol, so it goes first.
  const g = same.find((x) => x.site.startsWith("sc-domain:")) || same[0] || s.gsc.find((x) => d.endsWith(`.${siteOf(x)}`));
  const name = (x) => `${x.name || ""} ${x.account || ""}`.toLowerCase();
  const a = s.ga4.find((x) => name(x).includes(d)) || s.ga4.find((x) => name(x).includes(d.split(".")[0]));
  return { gsc_site: g ? g.site : null, ga4_property: a ? a.property : null };
}

const pathOf = (u) => { try { return new URL(u).pathname; } catch { return u; } };
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
// Google's position is an average; averages of averages are weighted by impressions.
function sum(rows) {
  const impressions = rows.reduce((s, r) => s + r.impressions, 0);
  return { clicks: rows.reduce((s, r) => s + r.clicks, 0), impressions, position: impressions ? r1(rows.reduce((s, r) => s + r.position * r.impressions, 0) / impressions) : null };
}
const group = (rows, key) => { const m = new Map(); for (const r of rows) { const k = r[key]; if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return m; };

// Search Console is two to three days behind, so a period ends on the last day that has data.
async function lastDays(site, n) {
  const today = new Date().toISOString().slice(0, 10);
  const days = (await searchAnalytics(site, { start: shift(today, -n - 6), end: today, dimensions: ["date"] })).sort((a, b) => (a.date < b.date ? -1 : 1));
  return { days, last: days.length ? days[days.length - 1].date : shift(today, -3) };
}

export async function gscReport(p, { days = 28 } = {}) {
  if (!p.gsc_site || !connected()) return { connected: false };
  const site = p.gsc_site;
  const n = Math.max(7, Math.min(Math.round(Number(days)) || 28, 180));
  return cached(`gsc:${p.id}:${site}:${p.ga4_property}:${n}:${(p.brand_terms || []).join(",")}`, 10 * 60_000, async () => {
    const brand = [cleanDomain(p.domain).split(".")[0], ...(p.brand_terms || [])].map((s) => String(s).toLowerCase()).filter((s) => s.length > 2);
    const { days: all, last } = await lastDays(site, n * 2);
    const start = shift(last, 1 - n), prevStart = shift(last, 1 - 2 * n), prevEnd = shift(last, -n);
    const [queries, before, pageRows, pairs, ga4] = await Promise.all([
      searchAnalytics(site, { start, end: last, dimensions: ["query"] }),
      searchAnalytics(site, { start: prevStart, end: prevEnd, dimensions: ["query"] }),
      searchAnalytics(site, { start, end: last, dimensions: ["page"], limit: 1000 }),
      searchAnalytics(site, { start, end: last, dimensions: ["query", "page"], limit: 50_000 }),
      p.ga4_property ? analytics(p.ga4_property, start, last).catch((e) => ({ error: e.message })) : null,
    ]);
    const byQuery = group(pairs, "query"), byPage = group(pairs, "page");
    const topPage = (q) => (byQuery.get(q) || []).reduce((best, r) => (!best || r.impressions > best.impressions ? r : best), null)?.page || null;

    const now = new Map(queries.map((r) => [r.query, r]));
    const lost = before.filter((r) => r.clicks >= 3 && r.clicks > (now.get(r.query)?.clicks || 0)).map((r) => {
      const c = now.get(r.query);
      return { query: r.query, clicks: c?.clicks || 0, prevClicks: r.clicks, change: (c?.clicks || 0) - r.clicks, position: r1(c?.position), prevPosition: r1(r.position) };
    }).sort((a, b) => a.change - b.change).slice(0, 200);

    const cannibal = [...byQuery].map(([query, rows]) => ({ query, rows: rows.filter((r) => r.impressions >= 20).sort((a, b) => b.impressions - a.impressions) })).filter((x) => x.rows.length >= 2)
      .map(({ query, rows }) => ({ query, pages: rows.length, impressions: sum(rows).impressions, clicks: sum(rows).clicks, urls: rows.slice(0, 5).map((r) => ({ page: r.page, impressions: r.impressions, position: r1(r.position) })) }))
      .sort((a, b) => b.impressions - a.impressions).slice(0, 150);

    const good = ga4 && !ga4.error ? ga4 : null;
    const pages = pageRows.sort((a, b) => b.clicks - a.clicks).slice(0, 500).map((r) => ({
      page: r.page, clicks: r.clicks, impressions: r.impressions, position: r1(r.position), queries: (byPage.get(r.page) || []).length,
      ...(good && (good.pages.get(pathOf(r.page)) || { sessions: 0, engaged: 0, rate: null, keyEvents: 0, revenue: 0 })),
    }));
    if (good) delete good.pages;
    return {
      connected: true, site, days: n, from: start, to: last, ga4Connected: !!good, ga4: good, ga4Error: ga4?.error,
      totals: { cur: sum(all.filter((r) => r.date >= start)), prev: sum(all.filter((r) => r.date >= prevStart && r.date <= prevEnd)) },
      daily: all.filter((r) => r.date >= start).map((r) => ({ day: r.date, clicks: r.clicks, impressions: r.impressions })),
      almostThere: queries.filter((r) => r.position >= 8 && r.position <= 20 && !brand.some((b) => r.query.toLowerCase().includes(b)))
        .sort((a, b) => b.impressions - a.impressions).slice(0, 300).map((r) => ({ query: r.query, clicks: r.clicks, impressions: r.impressions, position: r1(r.position), page: topPage(r.query) })),
      lost, cannibal, pages,
    };
  });
}

async function analytics(property, start, end) {
  const report = (dimensions, metrics, o) => analyticsReport(property, { start, end, dimensions, metrics, ...o });
  const [[total = {}], paths, sources] = await Promise.all([
    report([], ["sessions", "engagedSessions", "keyEvents", "totalRevenue"]),
    report(["pagePath"], ["sessions", "engagedSessions", "engagementRate", "keyEvents", "totalRevenue"], { orderBy: "sessions" }),
    report(["sessionSourceMedium"], ["sessions"], { orderBy: "sessions", limit: 1000 }),
  ]);
  const list = sources.map((r) => ({ source: r.sessionSourceMedium, sessions: r.sessions }));
  return {
    sessions: total.sessions || 0, engaged: total.engagedSessions || 0, keyEvents: total.keyEvents || 0, revenue: total.totalRevenue || 0,
    sources: list.slice(0, 15), organicSessions: list.filter((r) => /organic/i.test(r.source)).reduce((s, r) => s + r.sessions, 0),
    pages: new Map(paths.map((r) => [r.pagePath, { sessions: r.sessions, engaged: r.engagedSessions, rate: Math.round(r.engagementRate * 1000) / 1000, keyEvents: r.keyEvents, revenue: r.totalRevenue }])),
  };
}

// Top queries for rank-tracker import.
export async function topQueries(p, limit = 50) {
  if (!p.gsc_site || !connected()) return [];
  const { last } = await lastDays(p.gsc_site, 7);
  const rows = await searchAnalytics(p.gsc_site, { start: shift(last, -27), end: last, dimensions: ["query"] });
  return rows.sort((a, b) => b.impressions - a.impressions).slice(0, Math.max(1, Math.min(Number(limit) || 50, 1000))).map((r) => r.query);
}
