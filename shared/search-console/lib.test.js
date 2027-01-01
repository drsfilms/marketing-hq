import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { assertion, periods, shift, sitemapEntries, snapshot } from "./lib.js";
import { run } from "./worker.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const credentials = { client_email: "reader@example.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) };
const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString());

test("the sign-in request is signed by the private key and asks for read-only access", async () => {
  const [head, body, signature] = (await assertion(credentials, Date.UTC(2026, 11, 30))).split(".");
  assert.deepEqual(decode(head), { alg: "RS256", typ: "JWT" });
  const claims = decode(body);
  assert.equal(claims.iss, credentials.client_email);
  assert.equal(claims.scope, "https://www.googleapis.com/auth/webmasters.readonly");
  assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
  assert.equal(claims.exp - claims.iat, 3000);
  assert.ok(createVerify("RSA-SHA256").update(`${head}.${body}`).verify(publicKey, signature, "base64url"));
});

test("periods end on the last day with data and do not overlap", () => {
  assert.equal(shift("2026-03-01", -1), "2026-02-28");
  assert.deepEqual(periods("2026-12-27"), {
    "28d": { start: "2026-11-30", end: "2026-12-27" },
    prev28d: { start: "2026-11-02", end: "2026-11-29" },
    "90d": { start: "2026-09-29", end: "2026-12-27" },
  });
});

test("a sitemap gives pages, a sitemap index gives more sitemaps", () => {
  assert.deepEqual(sitemapEntries("<urlset><url><loc>https://example.com/a?x=1&amp;y=2</loc></url><url><loc> https://example.com/b </loc></url></urlset>"),
    { sitemaps: [], pages: ["https://example.com/a?x=1&y=2", "https://example.com/b"] });
  assert.deepEqual(sitemapEntries("<sitemapindex><sitemap><loc><![CDATA[https://example.com/s1.xml]]></loc></sitemap></sitemapindex>"),
    { sitemaps: ["https://example.com/s1.xml"], pages: [] });
});

// A stand-in for Google and for the site's sitemap file.
function google({ refuseInspection = false, refuseSignIn = false, refuseSite = false, ai = "rows" } = {}) {
  const calls = [];
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
  const fake = async (url, init = {}) => {
    url = String(url);
    calls.push({ url, auth: init.headers?.authorization, body: init.body });
    if (url === "https://oauth2.googleapis.com/token") return refuseSignIn ? json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, 400) : json({ access_token: "token-1" });
    if (refuseSite && url.startsWith("https://searchconsole.googleapis.com")) return json({ error: { message: "User does not have sufficient permission for site" } }, 403);
    if (url === "https://example.com/sitemap.xml") return new Response("<urlset><url><loc>https://example.com/</loc></url><url><loc>https://example.com/learn</loc></url></urlset>");
    if (url.endsWith("/sitemaps")) return json({ sitemap: [{ path: "https://example.com/sitemap.xml", lastDownloaded: "2026-12-29T01:00:00Z", errors: "0", warnings: "1", contents: [{ type: "web", submitted: "2" }] }] });
    if (url.endsWith("index:inspect")) {
      if (refuseInspection) return json({ error: { message: "You do not own this site" } }, 403);
      const page = JSON.parse(init.body).inspectionUrl;
      return json({ inspectionResult: { indexStatusResult: page.endsWith("/learn") ? { verdict: "NEUTRAL", coverageState: "Discovered - currently not indexed" } : { verdict: "PASS", coverageState: "Submitted and indexed", lastCrawlTime: "2026-12-28T10:00:00Z" } } });
    }
    const q = JSON.parse(init.body);
    if (q.scope === "generativeAi") {
      if (ai === "refused") return json({ error: { message: "Invalid value at 'scope'" } }, 400);
      if (ai === "none") return json({ responseAggregationType: "byPage" });
      return q.dimensions[0] === "date"
        ? json({ rows: [{ keys: ["2026-12-27"], clicks: 0, impressions: 3, ctr: 0 }, { keys: ["2026-12-20"], clicks: 1, impressions: 4, ctr: 0.25 }] })
        : json({ rows: [{ keys: ["https://example.com/learn"], clicks: 1, impressions: 7, ctr: 0.1429 }] });
    }
    if (q.dimensions[0] === "date") return json({ rows: [{ keys: ["2026-12-26"], clicks: 1, impressions: 30, position: 40 }, { keys: ["2026-12-27"], clicks: 0, impressions: 25, position: 44.44 }] });
    if (q.dimensions[0] === "query") return json({ rows: [{ keys: ["screenplay format"], clicks: 2, impressions: 100, position: 12.34 }] });
    if (q.dimensions[0] === "page") return json({ rows: [{ keys: ["https://example.com/"], clicks: 5, impressions: 400, position: 20 }] });
    return q.startDate === "2026-11-02" ? json({}) : json({ rows: [{ clicks: 5, impressions: 833, ctr: 0.0060024, position: 46.08 }] });
  };
  return { fake, calls };
}
const now = new Date("2026-12-30T16:00:00Z");

test("a snapshot holds totals, days, queries, pages, sitemaps and the index state of each sitemap page", async () => {
  const { fake, calls } = google();
  const s = await snapshot("sc-domain:example.com", JSON.stringify(credentials), { fetch: fake, now });
  assert.equal(s.lastDay, "2026-12-27");
  assert.deepEqual(s.totals["28d"], { start: "2026-11-30", end: "2026-12-27", clicks: 5, impressions: 833, ctr: 0.006, position: 46.1 });
  assert.deepEqual(s.totals.prev28d, { start: "2026-11-02", end: "2026-11-29", clicks: 0, impressions: 0, ctr: 0, position: null });
  assert.deepEqual(s.days.map((d) => d.date), ["2026-12-26", "2026-12-27"]);
  assert.deepEqual(s.queries, [{ query: "screenplay format", clicks: 2, impressions: 100, position: 12.3 }]);
  assert.deepEqual(s.sitemaps, [{ path: "https://example.com/sitemap.xml", lastDownloaded: "2026-12-29T01:00:00Z", pending: false, errors: 0, warnings: 1, submitted: 2 }]);
  assert.equal(s.index.listed, 2);
  assert.equal(s.index.checked, 2);
  assert.equal(s.index.indexed, 1);
  assert.equal(s.index.pages[1].coverage, "Discovered - currently not indexed");
  assert.deepEqual(s.errors, []);
  // Every Google call after the sign-in carries the token; the site's own sitemap file gets none.
  assert.ok(calls.filter((c) => c.url.startsWith("https://searchconsole.googleapis.com")).every((c) => c.auth === "Bearer token-1"));
  assert.equal(calls.find((c) => c.url === "https://example.com/sitemap.xml").auth, undefined);
  assert.ok(calls.some((c) => c.url.includes("/sites/sc-domain%3Aexample.com/searchAnalytics/query")));
});

test("what Google's AI answers showed is kept apart from the whole", async () => {
  const { fake, calls } = google();
  const s = await snapshot("sc-domain:example.com", JSON.stringify(credentials), { fetch: fake, now });
  assert.deepEqual(s.generativeAi, {
    start: "2026-11-30", end: "2026-12-27", clicks: 1, impressions: 7,
    days: [{ date: "2026-12-20", clicks: 1, impressions: 4 }, { date: "2026-12-27", clicks: 0, impressions: 3 }],
    pages: [{ page: "https://example.com/learn", clicks: 1, impressions: 7 }],
  });
  const asked = calls.filter((c) => c.url.endsWith("searchAnalytics/query")).map((c) => JSON.parse(c.body)).filter((q) => q.scope);
  assert.deepEqual(asked.map((q) => [q.scope, q.type, q.dimensions[0], q.startDate, q.endDate]),
    [["generativeAi", "web", "date", "2026-11-30", "2026-12-27"], ["generativeAi", "web", "page", "2026-11-30", "2026-12-27"]]);
});

test("no rows from the AI answers is a zero, a refusal is not", async () => {
  const none = await snapshot("sc-domain:example.com", JSON.stringify(credentials), { fetch: google({ ai: "none" }).fake, now });
  assert.deepEqual(none.generativeAi, { start: "2026-11-30", end: "2026-12-27", clicks: 0, impressions: 0, days: [], pages: [] });
  assert.deepEqual(none.errors, []);
  const refused = await snapshot("sc-domain:example.com", JSON.stringify(credentials), { fetch: google({ ai: "refused" }).fake, now });
  assert.deepEqual(refused.generativeAi, { start: "2026-11-30", end: "2026-12-27", clicks: null, impressions: null, days: null, pages: null });
  assert.equal(refused.errors.length, 2);
  assert.equal(refused.totals["28d"].impressions, 833);
});

test("a part Google refuses is named and the rest is kept", async () => {
  const { fake } = google({ refuseInspection: true });
  const s = await snapshot("sc-domain:example.com", JSON.stringify(credentials), { fetch: fake, now });
  assert.equal(s.totals["28d"].impressions, 833);
  assert.equal(s.index.checked, 0);
  assert.equal(s.errors.length, 2);
  assert.match(s.errors[0], /^inspect https:\/\/example\.com\/: Search Console: HTTP 403 You do not own this site$/);
});

test("an account that cannot see the site gives no snapshot at all", async () => {
  await assert.rejects(snapshot("sc-domain:example.com", JSON.stringify(credentials), { fetch: google({ refuseSite: true }).fake, now }),
    { message: "Search Console: HTTP 403 User does not have sufficient permission for site" });
});

test("bad credentials are reported without the key", async () => {
  await assert.rejects(snapshot("sc-domain:example.com", "{}", { fetch: google().fake, now }), /needs client_email and private_key/);
  const error = await snapshot("sc-domain:example.com", JSON.stringify(credentials), { fetch: google({ refuseSignIn: true }).fake, now }).catch((e) => e);
  assert.equal(error.message, "Google sign-in: HTTP 400 Invalid JWT Signature.");
});

test("the worker stores a good run as latest and by day, and a failed run beside it", async () => {
  const stored = new Map();
  const env = { SITES: '["sc-domain:example.com"]', GOOGLE_CREDENTIALS: JSON.stringify(credentials), SNAPSHOTS: { put: async (k, v) => void stored.set(k, v) } };
  const real = globalThis.fetch;
  try {
    globalThis.fetch = google().fake;
    await run(env, now);
    assert.deepEqual([...stored.keys()], ["sc-domain:example.com/2026-12-30.json", "sc-domain:example.com/latest.json"]);
    assert.equal(JSON.parse(stored.get("sc-domain:example.com/latest.json")).totals["28d"].clicks, 5);
    const good = stored.get("sc-domain:example.com/latest.json");
    globalThis.fetch = google({ refuseSignIn: true }).fake;
    await run(env, new Date("2026-12-31T16:00:00Z"));
    assert.equal(stored.get("sc-domain:example.com/latest.json"), good);
    assert.deepEqual(JSON.parse(stored.get("sc-domain:example.com/last-error.json")), { site: "sc-domain:example.com", at: "2026-12-31T16:00:00.000Z", error: "Google sign-in: HTTP 400 Invalid JWT Signature." });
  } finally {
    globalThis.fetch = real;
  }
});
