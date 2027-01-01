// Reads one Search Console site straight from Google's own API. Free and read-only.
// Runs in a Cloudflare Worker and in Node 22: only fetch and Web Crypto are used.

const TOKEN = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const API = "https://searchconsole.googleapis.com";

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const text64 = (value) => b64url(new TextEncoder().encode(JSON.stringify(value)));

/** The signed request a service account sends to Google to get an access token. */
export async function assertion(credentials, now = Date.now()) {
  const der = Uint8Array.from(atob(credentials.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const iat = Math.floor(now / 1000) - 10;
  const unsigned = `${text64({ alg: "RS256", typ: "JWT" })}.${text64({ iss: credentials.client_email, scope: SCOPE, aud: TOKEN, iat, exp: iat + 3000 })}`;
  return `${unsigned}.${b64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)))}`;
}

function readCredentials(raw) {
  let c;
  try { c = JSON.parse(raw || ""); } catch { throw new Error("GOOGLE_CREDENTIALS is not JSON"); }
  if (!c?.client_email || !c.private_key) throw new Error("GOOGLE_CREDENTIALS needs client_email and private_key");
  return c;
}

// Google's replies can echo what was sent, so an error keeps the status and Google's own message only.
async function call(doFetch, url, init, who) {
  const r = await doFetch(url, init);
  const body = await r.text();
  let json;
  try { json = JSON.parse(body); } catch { json = null; }
  if (!r.ok) throw new Error(`${who}: HTTP ${r.status} ${json?.error?.message || json?.error_description || json?.error || ""}`.trim());
  return json ?? {};
}

async function signIn(doFetch, credentials) {
  const body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: await assertion(credentials) });
  const r = await call(doFetch, TOKEN, { method: "POST", body }, "Google sign-in");
  if (!r.access_token) throw new Error("Google sign-in gave no access token");
  return r.access_token;
}

export const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
const round = (x, digits = 1) => (x == null ? null : Math.round(x * 10 ** digits) / 10 ** digits);

/** The date ranges a snapshot reports, all ending on the last day Google has data for. */
export function periods(lastDay) {
  return {
    "28d": { start: shift(lastDay, -27), end: lastDay },
    prev28d: { start: shift(lastDay, -55), end: shift(lastDay, -28) },
    "90d": { start: shift(lastDay, -89), end: lastDay },
  };
}

/** Page addresses in a sitemap file, and the addresses of further sitemap files if it is an index. */
export function sitemapEntries(xml) {
  const locs = [...String(xml).matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => m[1].replaceAll("&amp;", "&"));
  return /<sitemapindex[\s>]/i.test(xml) ? { sitemaps: locs, pages: [] } : { sitemaps: [], pages: locs };
}

const row = (r, key) => ({ ...(key && { [key]: r.keys?.[0] }), clicks: r.clicks || 0, impressions: r.impressions || 0, position: round(r.position) });

/**
 * One snapshot of a Search Console site: totals, days, top queries and pages, what Google's AI answers showed, sitemaps,
 * and whether each sitemap page is in Google's index. A part Google refuses is named in `errors`; the other parts are still returned.
 */
export async function snapshot(site, rawCredentials, { fetch: doFetch = fetch, now = new Date(), maxPages = 200 } = {}) {
  const key = await signIn(doFetch, readCredentials(rawCredentials));
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  const base = `${API}/webmasters/v3/sites/${encodeURIComponent(site)}`;
  const get = (url) => call(doFetch, url, { headers }, "Search Console");
  const post = (url, body) => call(doFetch, url, { method: "POST", headers, body: JSON.stringify(body) }, "Search Console");
  const query = async (range, dimensions = [], rowLimit = 1000, more = {}) =>
    (await post(`${base}/searchAnalytics/query`, { startDate: range.start, endDate: range.end, dimensions, rowLimit, type: "web", ...more })).rows || [];

  const errors = [];
  const part = async (name, fn, empty) => { try { return await fn(); } catch (e) { errors.push(`${name}: ${e.message}`); return empty; } };
  const today = now.toISOString().slice(0, 10);

  // Search Console is two to three days behind, so every period ends on the last day that has data.
  // This first read also proves the account can see the site: if Google refuses it, there is no snapshot.
  const recent = await query({ start: shift(today, -10), end: today }, ["date"]);
  const lastDay = recent.map((r) => r.keys[0]).sort().pop() || shift(today, -3);
  const ranges = periods(lastDay);

  const totals = {};
  for (const [name, range] of Object.entries(ranges)) {
    const [t] = await part(`totals ${name}`, () => query(range), []);
    totals[name] = { ...range, clicks: t?.clicks || 0, impressions: t?.impressions || 0, ctr: round(t?.ctr, 4) ?? 0, position: round(t?.position) };
  }
  // AI Overviews and AI Mode on their own (they are also inside the numbers above). Google gives no position and no queries
  // here, and no rows at all when nothing was shown: that is a zero. A refusal is not, so it leaves null and an error.
  const ai = async (dimension, rowLimit) => (await query(ranges["28d"], [dimension], rowLimit, { scope: "generativeAi" }))
    .map((r) => ({ [dimension]: r.keys[0], clicks: r.clicks || 0, impressions: r.impressions || 0 }));
  const [aiDays, aiPages, days, queries, pages, sitemaps] = await Promise.all([
    part("generative AI days", async () => (await ai("date")).sort((a, b) => (a.date < b.date ? -1 : 1)), null),
    part("generative AI pages", () => ai("page", 200), null),
    part("days", async () => (await query(ranges["28d"], ["date"])).map((r) => row(r, "date")).sort((a, b) => (a.date < b.date ? -1 : 1)), []),
    part("queries", async () => (await query(ranges["28d"], ["query"], 100)).map((r) => row(r, "query")), []),
    part("pages", async () => (await query(ranges["28d"], ["page"], 200)).map((r) => row(r, "page")), []),
    part("sitemaps", async () => ((await get(`${base}/sitemaps`)).sitemap || []).map((s) => ({
      path: s.path, lastDownloaded: s.lastDownloaded || null, pending: Boolean(s.isPending), errors: Number(s.errors || 0), warnings: Number(s.warnings || 0),
      submitted: (s.contents || []).reduce((n, c) => n + Number(c.submitted || 0), 0),
    })), []),
  ]);

  const sum = (field) => aiDays && aiDays.reduce((n, d) => n + d[field], 0);
  const generativeAi = { ...ranges["28d"], clicks: sum("clicks"), impressions: sum("impressions"), days: aiDays, pages: aiPages };

  // Which pages to ask about: the ones the site's own sitemaps list.
  const listed = await part("sitemap files", async () => {
    const found = new Set(), files = sitemaps.map((s) => s.path), seen = new Set();
    while (files.length && seen.size < 20 && found.size < maxPages) {
      const file = files.shift();
      if (seen.has(file)) continue;
      seen.add(file);
      const r = await doFetch(file);
      if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
      const entries = sitemapEntries(await r.text());
      files.push(...entries.sitemaps);
      for (const p of entries.pages) if (found.size < maxPages) found.add(p);
    }
    return [...found];
  }, []);

  const inspected = [];
  for (let i = 0; i < listed.length; i += 5) {
    inspected.push(...await Promise.all(listed.slice(i, i + 5).map((url) => part(`inspect ${url}`, async () => {
      const s = (await post(`${API}/v1/urlInspection/index:inspect`, { inspectionUrl: url, siteUrl: site, languageCode: "en-US" })).inspectionResult?.indexStatusResult || {};
      return { url, verdict: s.verdict || null, coverage: s.coverageState || null, lastCrawl: s.lastCrawlTime || null, fetch: s.pageFetchState || null, googleCanonical: s.googleCanonical || null };
    }, null))));
  }
  const index = inspected.filter(Boolean);

  return {
    site, at: now.toISOString(), lastDay, totals, days, queries, pages, generativeAi, sitemaps,
    index: { listed: listed.length, checked: index.length, indexed: index.filter((p) => p.verdict === "PASS").length, pages: index },
    errors,
  };
}
