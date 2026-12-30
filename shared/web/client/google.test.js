// Offline: node --test. A stand-in for Google checks the signature and answers like the real APIs.
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { afterEach, test } from "node:test";
import * as g from "./google.js";
import { timing } from "./index.js";

timing.second = 0;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const real = globalThis.fetch;
let calls;
function google(answer) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body });
    if (String(url).startsWith("https://oauth2.")) return Response.json({ access_token: "tok", expires_in: 3599 });
    return answer(calls.at(-1), calls.length);
  };
}
let n = 0; // a new address each time, so that no test sees another one's token
const account = () => { process.env.GOOGLE_CREDENTIALS = JSON.stringify({ type: "service_account", client_email: `robot${n++}@x.iam.gserviceaccount.com`, private_key: privateKey }); };
afterEach(() => { globalThis.fetch = real; delete process.env.GOOGLE_CREDENTIALS; });

test("a service account signs in once, read-only", async () => {
  account();
  google(() => Response.json({ siteEntry: [{ siteUrl: "sc-domain:a.com", permissionLevel: "siteFullUser" }, { siteUrl: "https://b.com/", permissionLevel: "siteUnverifiedUser" }] }));
  assert.deepEqual(await Promise.all([g.searchSites(), g.searchSites()]), [["sc-domain:a.com"], ["sc-domain:a.com"]]);
  const signIn = calls.filter((c) => c.url.includes("oauth2"));
  assert.equal(signIn.length, 1);
  assert.equal(signIn[0].init.headers["content-type"], undefined, "fetch sets the form type itself");
  const [head, claims, signature] = signIn[0].body.get("assertion").split(".");
  assert.ok(createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(publicKey, signature, "base64url"));
  const c = JSON.parse(Buffer.from(claims, "base64url"));
  assert.ok(c.scope.split(" ").every((s) => s.endsWith(".readonly")));
  assert.equal(calls.at(-1).init.headers.authorization, "Bearer tok");
});

test("a person's sign-in works too", async () => {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({ type: "authorized_user", client_id: "id", client_secret: "s", refresh_token: "r", quota_project_id: "p" });
  google(() => Response.json({ accountSummaries: [{ displayName: "Acme", propertySummaries: [{ property: "properties/12", displayName: "acme.com" }] }] }));
  assert.deepEqual(await g.analyticsProperties(), [{ property: "properties/12", name: "acme.com", account: "Acme" }]);
  assert.equal(calls[0].body.get("refresh_token"), "r");
  assert.equal(calls[1].init.headers["x-goog-user-project"], "p");
});

test("search rows get one field per dimension, over several pages", async () => {
  account();
  google((c) => Response.json({ rows: Array.from({ length: c.body.startRow ? 3 : 25_000 }, (_, i) => ({ keys: [`q${c.body.startRow + i}`, "https://a.com/"], clicks: 1, impressions: 10, ctr: 0.1, position: 4.5 })) }));
  const rows = await g.searchAnalytics("sc-domain:a.com", { start: "2026-12-01", end: "2026-12-28", dimensions: ["query", "page"], limit: 50_000 });
  assert.equal(rows.length, 25_003);
  assert.deepEqual(rows.at(-1), { query: "q25002", page: "https://a.com/", clicks: 1, impressions: 10, ctr: 0.1, position: 4.5 });
  assert.match(calls[1].url, /sites\/sc-domain%3Aa\.com\/searchAnalytics\/query$/);
});

test("a GA4 report becomes plain rows", async () => {
  account();
  google(() => Response.json({ rows: [{ dimensionValues: [{ value: "/" }], metricValues: [{ value: "12" }, { value: "0.5" }] }] }));
  assert.deepEqual(await g.analyticsReport("properties/12", { start: "28daysAgo", end: "yesterday", dimensions: ["pagePath"], metrics: ["sessions", "engagementRate"], orderBy: "sessions" }), [{ pagePath: "/", sessions: 12, engagementRate: 0.5 }]);
  assert.match(calls[1].url, /v1beta\/properties\/12:runReport$/);
  await assert.rejects(g.analyticsReport("../x", { metrics: ["sessions"] }), /not a GA4 property/);
});

test("says what is wrong", async () => {
  assert.equal(g.connected(), false);
  await assert.rejects(g.searchSites(), (e) => e.code === "NOT_CONNECTED");
  account();
  google(() => Response.json({ error: { code: 403, message: "User does not have sufficient permission" } }, { status: 403 }));
  await assert.rejects(g.searchSites(), /sufficient permission\. Check that the account can see/);
  process.env.GOOGLE_CREDENTIALS = "{}";
  await assert.rejects(g.searchSites(), /neither/);
});
