// Search Console + GA4, straight from Google's own APIs. Free. Needs GOOGLE_CREDENTIALS (see AGENTS.md).
//   - AI referral traffic: GA4 sessions whose source is an AI assistant (chatgpt.com, gemini, …)
//   - AI landing pages: which pages AI sends people to, joined with pages AI cites
//   - Search Console: clicks vs impressions (AI Overviews push impressions up, clicks down),
//     and long question-style queries = real prompts to track
import { analyticsProperties, analyticsReport, connected, searchAnalytics, searchSites } from "@app/client/google";
import { cleanDomain } from "./analyze.mjs";

const cache = new Map();
export const forget = () => cache.clear(); // for tests
async function cached(key, ms, fn) {
  const c = cache.get(key);
  if (c && Date.now() - c.at < ms) return c.v;
  const v = await fn();
  cache.set(key, { at: Date.now(), v });
  return v;
}

// AI assistants as GA4 sources. Order matters: first match wins.
export const AI_SOURCES = [
  { id: "chatgpt", name: "ChatGPT", re: /chatgpt|openai/i },
  { id: "gemini", name: "Gemini", re: /gemini|bard/i },
  { id: "copilot", name: "Copilot", re: /copilot|bing\.com\/chat/i },
  { id: "perplexity", name: "Perplexity", re: /perplexity/i },
  { id: "claude", name: "Claude", re: /claude/i },
  { id: "meta", name: "Meta AI", re: /meta\.ai/i },
  { id: "deepseek", name: "DeepSeek", re: /deepseek/i },
  { id: "grok", name: "Grok", re: /grok/i },
  { id: "you", name: "You.com", re: /(^|\.)you\.com/i },
];
const aiOf = (src) => { const s = AI_SOURCES.find((x) => x.re.test(String(src || ""))); return s ? s.id : null; };
const AI_FILTER = (fieldName) => ({ filter: { fieldName, stringFilter: { matchType: "PARTIAL_REGEXP", caseSensitive: false, value: "chatgpt|openai|gemini|bard|copilot|bing\\.com/chat|perplexity|claude|meta\\.ai|deepseek|grok|you\\.com" } } });

/** Every Search Console site and GA4 property the Google login can read. `errors` names a part Google refused. */
export async function sources() {
  if (!connected()) return { connected: false, gsc: [], ga4: [], errors: [] };
  return cached("sources", 10 * 60_000, async () => {
    const errors = [];
    const part = (name, p) => p.catch((e) => { errors.push(`${name}: ${e.message}`); return []; });
    const [sites, ga4] = await Promise.all([part("Search Console", searchSites()), part("Google Analytics", analyticsProperties())]);
    return { connected: true, gsc: sites.map((site) => ({ site })), ga4: ga4.map((p) => ({ ...p, property: String(p.property).replace(/\D/g, "") })), errors };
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

const pathOf = (u) => { try { return new URL(u).pathname.replace(/\/$/, "") || "/"; } catch { return String(u || "").replace(/\/$/, "") || "/"; } };
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);
const daysIn = (n) => Math.max(7, Math.min(Math.round(Number(n)) || 28, 365));
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);

// GA4: sessions, key events and revenue from AI assistants, by day and by assistant; AI landing pages.
export async function aiTraffic(b, { days = 28 } = {}) {
  if (!b.ga4_property || !connected()) return { connected: false };
  const n = daysIn(days);
  return cached(`ga4:${b.ga4_property}:${n}`, 10 * 60_000, async () => {
    const end = today(), start = shift(end, 1 - n);
    const report = (o) => analyticsReport(b.ga4_property, { start, end, ...o });
    const before = { start: shift(end, 1 - 2 * n), end: shift(end, -n) };
    const bySource = { dimensions: ["sessionSource"], filter: AI_FILTER("sessionSource") };
    const [byDay, now, prev, [all = {}], landing] = await Promise.all([
      report({ ...bySource, dimensions: ["date", "sessionSource"], metrics: ["sessions", "keyEvents"] }),
      report({ ...bySource, metrics: ["sessions", "engagedSessions", "keyEvents", "totalRevenue"] }),
      report({ ...bySource, ...before, metrics: ["sessions", "keyEvents"] }),
      report({ metrics: ["sessions"] }),
      report({ ...bySource, dimensions: ["landingPage", "sessionSource"], metrics: ["sessions"], orderBy: "sessions", limit: 2000 }),
    ]);
    const per = {};
    const of = (r) => { const id = aiOf(r.sessionSource); return id && (per[id] ||= { sessions: 0, engaged: 0, keyEvents: 0, revenue: 0, prevSessions: 0, prevKeyEvents: 0 }); };
    for (const r of now) { const x = of(r); if (x) { x.sessions += r.sessions; x.engaged += r.engagedSessions; x.keyEvents += r.keyEvents; x.revenue += r.totalRevenue; } }
    for (const r of prev) { const x = of(r); if (x) { x.prevSessions += r.sessions; x.prevKeyEvents += r.keyEvents; } }
    const assistants = AI_SOURCES.filter((s) => per[s.id]).map((s) => ({ id: s.id, name: s.name, ...per[s.id] })).sort((x, y) => y.sessions - x.sessions);
    const dayMap = {}, pages = {};
    for (const r of byDay) {
      const id = aiOf(r.sessionSource); if (!id) continue;
      const day = r.date.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3"); // GA4 writes 20261229
      const d = dayMap[day] ||= { day, sessions: 0, keyEvents: 0, by: {} };
      d.sessions += r.sessions; d.keyEvents += r.keyEvents; d.by[id] = (d.by[id] || 0) + r.sessions;
    }
    for (const r of landing) {
      const id = aiOf(r.sessionSource); if (!id || r.landingPage === "(not set)") continue;
      const path = pathOf(r.landingPage || "/");
      const x = pages[path] ||= { path, sessions: 0, by: {} };
      x.sessions += r.sessions; x.by[id] = (x.by[id] || 0) + r.sessions;
    }
    const sum = (k) => assistants.reduce((s, a) => s + a[k], 0);
    const siteSessions = all.sessions || 0;
    return {
      connected: true, property: b.ga4_property, days: n,
      totals: { sessions: sum("sessions"), prevSessions: sum("prevSessions"), keyEvents: sum("keyEvents"), prevKeyEvents: sum("prevKeyEvents"), revenue: sum("revenue"), engaged: sum("engaged"),
        siteSessions, share: siteSessions ? Math.round((sum("sessions") / siteSessions) * 1000) / 10 : 0 },
      assistants,
      daily: Object.values(dayMap).sort((x, y) => x.day.localeCompare(y.day)),
      landing: Object.values(pages).sort((x, y) => y.sessions - x.sessions).slice(0, 300),
    };
  });
}

// Search Console: clicks/impressions trend, and long question-style queries (prompt candidates).
const isQuestion = (q) => /^(how|what|which|who|why|when|where|is|are|can|does|do|should|best|top|vs|compare|alternatives?)\b/i.test(q) || / vs /i.test(q) || q.split(" ").length >= 6;
export async function searchConsole(b, { days = 28 } = {}) {
  if (!b.gsc_site || !connected()) return { connected: false };
  const site = b.gsc_site, n = daysIn(days);
  return cached(`gsc:${site}:${n}`, 10 * 60_000, async () => {
    // Search Console is two to three days behind, so a period ends on the last day that has data.
    // Totals come from the days, not the queries: Google leaves rare queries out of the query list.
    const end = today();
    const all = (await searchAnalytics(site, { start: shift(end, -Math.max(2 * n, 90) - 6), end, dimensions: ["date"] })).sort((x, y) => (x.date < y.date ? -1 : 1));
    const last = all.length ? all[all.length - 1].date : shift(end, -3), start = shift(last, 1 - n);
    const [queries, pages] = await Promise.all([
      searchAnalytics(site, { start, end: last, dimensions: ["query"] }),
      searchAnalytics(site, { start, end: last, dimensions: ["page"] }),
    ]);
    const total = (from, to) => {
      const rows = all.filter((r) => r.date >= from && r.date <= to);
      const clicks = rows.reduce((s, r) => s + r.clicks, 0), impressions = rows.reduce((s, r) => s + r.impressions, 0);
      return { clicks, impressions, ctr: impressions ? Math.round((clicks / impressions) * 10000) / 100 : null };
    };
    const byImpressions = (x, y) => y.impressions - x.impressions;
    return {
      connected: true, site, days: n,
      totals: { cur: total(start, last), prev: total(shift(last, 1 - 2 * n), shift(last, -n)) },
      daily: all.filter((r) => r.date > shift(last, -Math.max(n, 90))).map((r) => ({ day: r.date, clicks: r.clicks, impressions: r.impressions })),
      questions: queries.filter((r) => r.impressions >= 5 && isQuestion(r.query)).sort(byImpressions).slice(0, 300).map((r) => ({ query: r.query, clicks: r.clicks, impressions: r.impressions, position: r1(r.position) })),
      pages: pages.sort(byImpressions).slice(0, 2000).map((r) => ({ path: pathOf(r.page), clicks: r.clicks, impressions: r.impressions })),
    };
  });
}

// The brand's pages, joined three ways on the URL path: times cited in AI answers, AI-assistant
// sessions (GA4) and Google clicks / impressions (Search Console).
export function joinPages(citedUrls, traffic, gsc = null) {
  const land = new Map(((traffic && traffic.landing) || []).map((p) => [p.path, p]));
  const sc = new Map();
  for (const p of (gsc && gsc.pages) || []) { const x = sc.get(p.path) || { clicks: 0, impressions: 0 }; x.clicks += p.clicks; x.impressions += p.impressions; sc.set(p.path, x); }
  const out = new Map();
  const row = (p, url) => out.get(p) || { path: p, url, cited: 0, engines: new Set(), aiSessions: 0, by: {}, googleClicks: 0, googleImpressions: 0 };
  for (const u of citedUrls) {
    const p = pathOf(u.url);
    const x = row(p, u.url);
    x.cited += u.answers; for (const e of u.engines) x.engines.add(e);
    out.set(p, x);
  }
  for (const [p, l] of land) { const x = row(p, null); x.aiSessions = l.sessions; x.by = l.by; out.set(p, x); }
  // Search Console only adds numbers to pages AI cites or AI sends visits to (not every page of the site).
  for (const x of out.values()) { const g = sc.get(x.path); if (g) { x.googleClicks = g.clicks; x.googleImpressions = g.impressions; } }
  return [...out.values()].map((x) => ({ ...x, engines: [...x.engines] })).sort((a, b) => (b.aiSessions + b.cited * 5) - (a.aiSessions + a.cited * 5));
}
