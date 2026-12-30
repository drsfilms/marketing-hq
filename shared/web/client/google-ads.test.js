// Offline. Only the stand-in sees these temporary credentials.
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import * as g from "./google-ads.js";
import { CallError, timing } from "./index.js";

timing.second = 0;
const real = globalThis.fetch;
const id = "1234567890";
let calls, signIns, answer, serial = 0;
beforeEach(() => {
  process.env.GOOGLE_ADS_CREDENTIALS = JSON.stringify({
    type: "authorized_user", client_id: "client", client_secret: "example", refresh_token: `refresh-${++serial}`,
  });
  calls = [];
  signIns = [];
  answer = () => Response.json({});
  globalThis.fetch = async (url, init) => {
    if (url === "https://oauth2.googleapis.com/token") {
      signIns.push(init.body);
      return Response.json({ access_token: "stand-in" });
    }
    const call = { url, ...init, body: init.body && JSON.parse(init.body) };
    calls.push(call);
    return answer(call, calls.length);
  };
});
afterEach(() => {
  globalThis.fetch = real;
  delete process.env.GOOGLE_ADS_CREDENTIALS;
  delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
  delete process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
  delete process.env.GOOGLE_ADS_API_VERSION;
});

test("service accounts sign in once, with an optional subject and no developer token", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  for (const subject of [undefined, "owner@example.com"]) {
    process.env.GOOGLE_ADS_CREDENTIALS = JSON.stringify({
      type: "service_account", client_email: "bot@example.com", private_key: privateKey, subject,
    });
    answer = () => Response.json({ resourceNames: [`customers/${id}`] });
    assert.deepEqual(await Promise.all([g.customers(), g.customers()]), [[id], [id]]);
    const [head, claims, signature] = signIns.at(-1).get("assertion").split(".");
    assert.ok(createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(publicKey, signature, "base64url"));
    const payload = JSON.parse(Buffer.from(claims, "base64url"));
    assert.equal(payload.scope, "https://www.googleapis.com/auth/adwords");
    assert.equal(payload.sub, subject);
  }
  assert.equal(signIns.length, 2);
  assert.equal(calls[0].url, "https://googleads.googleapis.com/v26/customers:listAccessibleCustomers");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers.authorization, "Bearer stand-in");
  assert.equal(calls[0].headers["developer-token"], undefined);
});

test("a person's sign-in, account details and optional manager headers", async () => {
  assert.equal(g.connected(), true);
  process.env.GOOGLE_ADS_DEVELOPER_TOKEN = "developer";
  process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = "222-333-4444";
  process.env.GOOGLE_ADS_API_VERSION = "v27";
  const conversionTrackingSetting = { conversionTrackingStatus: "CONVERSION_TRACKING_MANAGED_BY_SELF", conversionTrackingId: "77" };
  answer = () => Response.json({ results: [{ customer: {
    id, descriptiveName: "Shop", currencyCode: "EUR", timeZone: "Europe/Paris", manager: false, testAccount: true,
    status: "ENABLED", conversionTrackingSetting,
  } }] });
  assert.deepEqual(await g.accountInfo("123-456-7890"), {
    id, name: "Shop", currency: "EUR", timeZone: "Europe/Paris", manager: false, testAccount: true,
    status: "ENABLED", conversionTracking: conversionTrackingSetting,
  });
  assert.equal(signIns[0].get("grant_type"), "refresh_token");
  assert.equal(signIns[0].get("refresh_token"), `refresh-${serial}`);
  assert.equal(calls[0].url, `https://googleads.googleapis.com/v27/customers/${id}/googleAds:search`);
  assert.match(calls[0].body.query, /FROM customer /);
  assert.equal(calls[0].headers["developer-token"], "developer");
  assert.equal(calls[0].headers["login-customer-id"], "2223334444");
});

test("bad ids and missing credentials are caught locally", async () => {
  assert.equal(g.customer("customers/0123456789"), "0123456789");
  for (const value of ["../1234567890", "123", "12345678901", "123abc4567890"]) assert.throws(() => g.customer(value), CallError);
  delete process.env.GOOGLE_ADS_CREDENTIALS;
  assert.equal(g.connected(), false);
  await assert.rejects(g.customers(), { code: "NOT_CONNECTED" });
  process.env.GOOGLE_ADS_CREDENTIALS = "bad json";
  await assert.rejects(g.customers(), /GOOGLE_ADS_CREDENTIALS is not JSON/);
  assert.equal(calls.length + signIns.length, 0);
});

test("search follows tokens, with no page size, and honors limitPages", async () => {
  const query = "SELECT campaign.id FROM campaign";
  answer = ({ body }) => Response.json(body.pageToken ? { results: [{ campaign: { id: "2" } }] }
    : { results: [{ campaign: { id: "1" } }], nextPageToken: "more" });
  assert.deepEqual(await g.search(id, query), [{ campaign: { id: "1" } }, { campaign: { id: "2" } }]);
  assert.deepEqual(await g.search(id, query, { limitPages: 1 }), [{ campaign: { id: "1" } }]);
  assert.deepEqual(calls.map((c) => c.body), [{ query }, { query, pageToken: "more" }, { query }]);
});

test("a read retries a server error but stops on a repeated page token", async () => {
  answer = (c, n) => n === 1 ? new Response("", { status: 503 }) : Response.json({ nextPageToken: "stuck" });
  await assert.rejects(g.search(id, "SELECT campaign.id FROM campaign"), /repeated a page token/);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.equal(calls[2].body.pageToken, "stuck");
});

test("both mutate methods require a real boolean before sign-in", async () => {
  for (const options of [undefined, null, {}, { validateOnly: "false" }, { validateOnly: 0 }]) {
    await assert.rejects(g.mutate(id, [], options), /validateOnly/);
    await assert.rejects(g.mutateResource(id, "adGroupAds", [], options), /validateOnly/);
  }
  assert.equal(calls.length + signIns.length, 0);
  const ops = [{ remove: "customers/1234567890/adGroupAds/7~8" }];
  await g.mutate(id, [{ adGroupAdOperation: ops[0] }], { validateOnly: true });
  await g.mutateResource(id, "adGroupAds", ops, { validateOnly: false, partialFailure: true });
  assert.match(calls[0].url, /googleAds:mutate$/);
  assert.deepEqual(calls[0].body, { mutateOperations: [{ adGroupAdOperation: ops[0] }], validateOnly: true });
  assert.match(calls[1].url, /adGroupAds:mutate$/);
  assert.deepEqual(calls[1].body, { operations: ops, validateOnly: false, partialFailure: true });
});

test("mutations are never retried after a lost response, server error or refusal", async () => {
  const options = { validateOnly: false };
  for (const send of [() => g.mutate(id, [], options), () => g.mutateResource(id, "adGroupAds", [], options)]) {
    const before = calls.length;
    answer = () => { throw new Error("lost"); };
    await assert.rejects(send(), { sent: null, retry: false });
    for (const status of [503, 429, 400, 408, 409, 499]) {
      answer = () => Response.json({ error: { message: "failed" } }, { status });
      await assert.rejects(send(), { sent: [429, 400].includes(status) ? false : null, retry: false, providerStatus: status });
    }
    assert.equal(calls.length - before, 7);
  }
});

test("GoogleAdsFailure keeps the message, code and indexed field path", async () => {
  const detail = {
    message: "This account cannot edit ads.", errorCode: { authorizationError: "USER_PERMISSION_DENIED" },
    location: { fieldPathElements: [{ fieldName: "operations", index: 0 }, { fieldName: "update" }] },
  };
  answer = () => Response.json({ error: {
    message: "Request failed", status: "PERMISSION_DENIED", details: [{ errors: [detail] }, { requestId: "2" }],
  } }, { status: 403 });
  await assert.rejects(g.mutateResource(id, "adGroupAds", [], { validateOnly: true }), (e) => {
    assert.ok(e instanceof CallError);
    assert.equal(e.sent, false);
    assert.deepEqual(e.details, [detail]);
    assert.match(e.message, /USER_PERMISSION_DENIED.*operations\[0\].update.*cannot edit ads.*GOOGLE_ADS_DEVELOPER_TOKEN/);
    return true;
  });
});

const campaign = { id: "42", name: "Shopping" };
const adGroup = { id: "7", name: "Shoes", status: "ENABLED" };
const group = { campaignId: "42", campaignName: "Shopping", adGroupId: "7", adGroupName: "Shoes" };
const range = { start: "2026-01-01", end: "2026-01-31" };
const results = (...rows) => { answer = () => Response.json({ results: rows }); };

test("campaigns combine budget, networks, geo settings and both standard and portfolio bids", async () => {
  const biddingStrategy = "customers/1234567890/biddingStrategies/1";
  answer = ({ body }) => Response.json({ results: body.query.includes("FROM bidding_strategy") ? [
    { biddingStrategy: { resourceName: biddingStrategy, targetRoas: { targetRoas: 3.4, cpcBidCeilingMicros: "3450000" } } },
  ] : [{
    campaign: {
      ...campaign, status: "ENABLED", servingStatus: "SERVING", advertisingChannelType: "SEARCH", advertisingChannelSubType: "UNKNOWN",
      biddingStrategyType: "MAXIMIZE_CONVERSIONS", maximizeConversions: { targetCpaMicros: "25000000" },
      networkSettings: { targetContentNetwork: false, targetSearchNetwork: true }, geoTargetTypeSetting: { positiveGeoTargetType: "PRESENCE" },
      aiMaxSetting: { enableAiMax: true },
    },
    campaignBudget: { id: "4", amountMicros: "23500000", resourceName: "customers/1234567890/campaignBudgets/4" },
  }, { campaign: { id: "43", biddingStrategy } }, { campaign: {
    id: "44", targetImpressionShare: { location: "TOP_OF_PAGE", locationFractionMicros: "800000", cpcBidCeilingMicros: "6000000" },
  } }] });
  const [a, b, c] = await g.campaigns(id);
  assert.match(calls[0].body.query, /FROM campaign /);
  assert.deepEqual([a.id, a.status, a.servingStatus, a.channelType, a.channelSubType, a.biddingStrategyType],
    ["42", "ENABLED", "SERVING", "SEARCH", "UNKNOWN", "MAXIMIZE_CONVERSIONS"]);
  assert.deepEqual([a.budgetId, a.budgetAmount, a.targetCpa, a.targetRoas, a.targetContentNetwork, a.targetSearchNetwork, a.positiveGeoTargetType, a.enableAiMax],
    ["4", 23.5, 25, null, false, true, "PRESENCE", true]);
  assert.deepEqual([b.targetRoas, b.cpcBidCeiling], [3.4, 3.45]);
  assert.deepEqual([c.impressionShareLocation, c.impressionShareFraction, c.cpcBidCeiling], ["TOP_OF_PAGE", 0.8, 6]);
});

test("budget, ad group and conversion action settings", async () => {
  results({ campaignBudget: { id: "55", amountMicros: "50123456", referenceCount: "2", explicitlyShared: true } });
  const [budget] = await g.budgets(id);
  assert.match(calls.at(-1).body.query, /FROM campaign_budget/);
  assert.deepEqual([budget.id, budget.amount, budget.referenceCount, budget.explicitlyShared], ["55", 50.123456, 2, true]);
  results({ campaign, adGroup: { ...adGroup, type: "SEARCH_STANDARD", cpcBidMicros: "2500000" } });
  const [ad] = await g.adGroups(id);
  assert.match(calls.at(-1).body.query, /FROM ad_group /);
  assert.deepEqual([ad.id, ad.name, ad.campaignId, ad.cpcBid, ad.status], ["7", "Shoes", "42", 2.5, "ENABLED"]);
  results({ conversionAction: { id: "6", name: "Buy", primaryForGoal: false, type: "WEBPAGE", category: "PURCHASE" } });
  const [action] = await g.conversionActions(id);
  assert.match(calls.at(-1).body.query, /FROM conversion_action/);
  assert.deepEqual([action.id, action.name, action.primaryForGoal, action.category], ["6", "Buy", false, "PURCHASE"]);
});

test("positive and negative keywords, campaign exclusions and attached shared lists", async () => {
  const k = { criterionId: "81", keyword: { text: "shoes", matchType: "EXACT" }, status: "ENABLED" };
  results({ campaign, adGroup, adGroupCriterion: { ...k, qualityInfo: { qualityScore: 7 }, systemServingStatus: "ELIGIBLE", approvalStatus: "APPROVED" } },
    { campaign, adGroup, adGroupCriterion: { ...k, criterionId: "82", negative: true } });
  const [pos, neg] = await g.keywords(id);
  assert.match(calls.at(-1).body.query, /FROM ad_group_criterion/);
  assert.deepEqual([pos.negative, pos.qualityScore, pos.approvalStatus, pos.systemServingStatus, pos.adGroupStatus], [false, 7, "APPROVED", "ELIGIBLE", "ENABLED"]);
  assert.deepEqual([neg.criterionId, neg.negative, neg.text, neg.matchType, neg.qualityScore], ["82", true, "shoes", "EXACT", null]);
  results({ campaign, campaignCriterion: { ...k, resourceName: "customers/1234567890/campaignCriteria/42~81" } });
  const [excluded] = await g.campaignNegatives(id);
  assert.match(calls.at(-1).body.query, /FROM campaign_criterion.*\s+WHERE .*negative = TRUE/);
  assert.deepEqual([excluded.campaignId, excluded.text, excluded.matchType], ["42", "shoes", "EXACT"]);
  const sharedSet = "customers/1234567890/sharedSets/4";
  answer = ({ body }) => Response.json({ results: body.query.includes("FROM campaign_shared_set") ? [
    { campaign, campaignSharedSet: { sharedSet }, sharedSet: { id: "4", name: "Block", type: "NEGATIVE_KEYWORDS", memberCount: "1" } },
  ] : [{ sharedCriterion: { ...k, sharedSet } }, { sharedCriterion: { ...k, sharedSet: "other" } }] });
  assert.deepEqual(await g.sharedNegatives(id), [{
    campaignId: "42", campaignName: "Shopping", sharedSetId: "4", sharedSetName: "Block", type: "NEGATIVE_KEYWORDS",
    memberCount: 1, criterionId: "81", text: "shoes", matchType: "EXACT",
  }]);
  assert.match(calls.at(-1).body.query, /FROM shared_criterion/);
});

test("ad copy, destination and policy status", async () => {
  results({ campaign, adGroup, adGroupAd: {
    ad: { id: "9", finalUrls: ["https://example.com/"], responsiveSearchAd: { headlines: [{ text: "Walk" }, { text: "Run" }], descriptions: [{ text: "Shop." }] } },
    status: "PAUSED", policySummary: { approvalStatus: "DISAPPROVED", reviewStatus: "REVIEWED" },
  } });
  const [ad] = await g.ads(id);
  assert.match(calls[0].body.query, /FROM ad_group_ad /);
  assert.deepEqual([ad.id, ad.adGroupId, ad.status, ad.approvalStatus, ad.reviewStatus], ["9", "7", "PAUSED", "DISAPPROVED", "REVIEWED"]);
  assert.deepEqual([ad.headlines, ad.descriptions, ad.finalUrls], [["Walk", "Run"], ["Shop."], ["https://example.com/"]]);
});

test("daily reports keep spend on removed campaigns, with the right dimensions", async () => {
  const date = range.start;
  const metrics = { costMicros: "5990000", clicks: "3", impressions: "51", conversions: 0.5, conversionsValue: 17, allConversions: 2, allConversionsValue: 30 };
  const stats = { date, cost: 5.99, clicks: 3, impressions: 51, conversions: 0.5, conversionsValue: 17, allConversions: 2, allConversionsValue: 30 };
  const camp = { campaignId: "42", campaignName: "Shopping" };
  const term = { searchTerm: "blue shoes", status: "NONE" };
  const page = { unexpandedFinalUrl: "https://example.com/shoes" };
  const cases = [
    [g.campaignDays, "campaign", { segments: { date, adNetworkType: "SEARCH_PARTNERS" } }, { ...camp, adNetworkType: "SEARCH_PARTNERS" }],
    [g.adGroupDays, "ad_group", { adGroup }, group],
    [g.adDays, "ad_group_ad", { adGroup, adGroupAd: { ad: { id: "9" } } }, { ...group, adId: "9" }],
    [g.landingPageDays, "landing_page_view", { landingPageView: page }, { ...camp, ...page }],
    [g.searchTermDays, "search_term_view", {
      adGroup, searchTermView: term, segments: { date, keyword: { info: { text: "shoes", matchType: "BROAD" } } },
    }, { ...group, ...term, keyword: "shoes", matchType: "BROAD" }],
  ];
  for (const [report, from, row, dimensions] of cases) {
    results({ campaign, segments: { date }, metrics, ...row });
    assert.deepEqual(await report(id, range), [{ ...dimensions, ...stats }]);
    const q = calls.at(-1).body.query;
    assert.equal(q.match(/FROM (\w+)/)[1], from);
    assert.match(q, /BETWEEN '2026-01-01' AND '2026-01-31'.*'REMOVED'/);
  }
  assert.match(calls.at(-1).body.query, /segments.keyword.info.text, segments.keyword.info.match_type/);
  await assert.rejects(g.campaignDays(id, { ...range, end: "2026-01-01' OR 1" }), CallError);
});

test("conversion actions never request spend, and missing impression shares stay unknown", async () => {
  results({ campaign, adGroup, segments: { date: range.start, conversionActionName: "Sale" }, metrics: { conversions: 0.7, allConversions: 2 } });
  assert.deepEqual(await g.conversionDays(id, range), [{
    ...group, date: range.start, conversionActionName: "Sale", conversions: 0.7, allConversions: 2, conversionsValue: 0, allConversionsValue: 0,
  }]);
  assert.match(calls[0].body.query, /segments.conversion_action_name.*FROM ad_group/);
  assert.doesNotMatch(calls[0].body.query, /cost|clicks|impressions/);
  results({ campaign, segments: { date: range.end }, metrics: { impressions: "20", searchImpressionShare: 0.8, searchBudgetLostImpressionShare: 0 } });
  const [share] = await g.impressionShareDays(id, range);
  assert.match(calls[1].body.query, /FROM campaign\s+WHERE .*REMOVED/);
  assert.deepEqual([share.date, share.impressions, share.searchImpressionShare, share.searchBudgetLostImpressionShare, share.searchRankLostImpressionShare],
    [range.end, 20, 0.8, 0, null]);
});

test("change events respect the date window and row cap", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-01-31T12:00:00Z"));
  const oldResource = { campaign: { status: "PAUSED" } }, newResource = { campaign: { status: "ENABLED" } };
  results({ changeEvent: {
    changeDateTime: "2026-01-09 14:32:00.123456", campaign: "customers/1234567890/campaigns/42", changeResourceType: "CAMPAIGN",
    resourceChangeOperation: "UPDATE", changedFields: "status", oldResource, newResource,
  } });
  const [change] = await g.changes(id, { ...range, start: "2025-10-01" });
  assert.match(calls[0].body.query, /FROM change_event WHERE change_event.change_date_time >= '2026-01-02 00:00:00'/);
  assert.match(calls[0].body.query, /LIMIT 10000$/);
  assert.deepEqual([change.date, change.campaignId, change.operation, change.changedFields, change.oldResource, change.newResource],
    ["2026-01-09", "42", "UPDATE", "status", oldResource, newResource]);
  assert.deepEqual(await g.changes(id, { start: "2025-01-01", end: "2025-02-01" }), []);
  assert.equal(calls.length, 1);
});

const url = "https://example.com/shoes";
test("keyword ideas send exactly one seed and target Google Search", async () => {
  assert.deepEqual(await g.keywordIdeas(id, { url }), []);
  assert.equal(calls[0].url, `https://googleads.googleapis.com/v26/customers/${id}:generateKeywordIdeas`);
  assert.equal(calls[0].method, "POST");
  const defaults = {
    language: "languageConstants/1000", geoTargetConstants: ["geoTargetConstants/2840"],
    keywordPlanNetwork: "GOOGLE_SEARCH", includeAdultKeywords: false, pageSize: 1000,
  };
  assert.deepEqual(calls[0].body, { ...defaults, urlSeed: { url } });
  const keywords = Array.from({ length: 20 }, (_, i) => `shoes ${i}`);
  await g.keywordIdeas(id, { keywords, language: "1002", locations: [2250, "geoTargetConstants/2124"], limit: 12000 });
  assert.deepEqual(calls[1].body, {
    ...defaults, keywordSeed: { keywords }, language: "languageConstants/1002",
    geoTargetConstants: ["geoTargetConstants/2250", "geoTargetConstants/2124"], pageSize: 10000,
  });
  await g.keywordIdeas(id, { url, keywords: [" boots ", " "], locations: [] });
  assert.deepEqual(calls[2].body, { ...defaults, geoTargetConstants: [], keywordAndUrlSeed: { url, keywords: ["boots"] } });
});

test("invalid keyword requests and a zero limit make no calls", async () => {
  for (const options of [undefined, {}, { url: " ", keywords: [""] }, { keywords: "boots" }, { url, locations: Array(11).fill("2840") },
    { url, limit: -1 }, { url, limit: 0.5 }, { url, language: "../1000" }]) {
    await assert.rejects(g.keywordIdeas(id, options), CallError);
  }
  for (const page of [url, undefined]) {
    await assert.rejects(g.keywordIdeas(id, { url: page, keywords: Array(21).fill("boots") }), /20 keywords/);
  }
  assert.deepEqual(await g.keywordIdeas(id, { url, limit: 0 }), []);
  assert.equal(calls.length + signIns.length, 0);
});

test("keyword ideas follow short pages, retry reads, distinguish zero from missing and stop at the limit", async () => {
  answer = (c, n) => {
    if (n === 1) return Response.json({ error: { message: "Busy" } }, { status: 429 });
    if (!c.body.pageToken) return Response.json({ results: [{ text: "boots", keywordIdeaMetrics: {
      avgMonthlySearches: "1234", competition: "HIGH", competitionIndex: "88",
      lowTopOfPageBidMicros: "250000", highTopOfPageBidMicros: "3456789",
    } }], nextPageToken: "next" });
    return Response.json({ results: [
      { text: "shoes", keywordIdeaMetrics: { avgMonthlySearches: "0", competitionIndex: "0", lowTopOfPageBidMicros: "0" } },
      { text: "slippers" }, { text: "extra" },
    ], nextPageToken: "unused" });
  };
  assert.deepEqual(await g.keywordIdeas(id, { url, limit: 3 }), [
    { keyword: "boots", searches: 1234, competition: "HIGH", competitionIndex: 88, lowBid: 0.25, highBid: 3.456789 },
    { keyword: "shoes", searches: 0, competition: null, competitionIndex: 0, lowBid: 0, highBid: null },
    { keyword: "slippers", searches: null, competition: null, competitionIndex: null, lowBid: null, highBid: null },
  ]);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.deepEqual(calls[2].body, { ...calls[0].body, pageToken: "next" });
});

test("keyword requests share a clock per customer, including pages and concurrent callers", async (t) => {
  let now = 10000;
  const waits = [];
  timing.second = 1000;
  t.after(() => { timing.second = 0; });
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (done, ms) => { waits.push(ms); now += ms; done(); });
  const ask = (customer) => g.keywordIdeas(customer, { url });
  await Promise.all([ask("1111111111"), ask("2222222222")]);
  assert.deepEqual(waits, []);
  now += 250;
  await Promise.all([ask("111-111-1111"), ask("1111111111")]);
  assert.deepEqual(waits, [750, 1000]);
  answer = ({ body }) => Response.json(body.pageToken ? {} : { nextPageToken: "2" });
  await ask("1111111111");
  assert.deepEqual(waits, [750, 1000, 1000, 1000]);
});

test("Google cannot echo a token into an error message or its details", async () => {
  process.env.GOOGLE_ADS_DEVELOPER_TOKEN = "example/+key";
  answer = () => Response.json({ error: {
    message: "Refused stand-in and example%2F%2Bkey",
    details: [{ errors: [{ message: "Invalid example/+key", trigger: { stringValue: "stand-in" } }] }],
  } }, { status: 403 });
  await assert.rejects(g.customers(), (e) => {
    assert.match(e.message, /Refused.*GOOGLE_ADS_DEVELOPER_TOKEN/);
    assert.doesNotMatch(e.message + JSON.stringify(e.details), /stand-in|example/);
    return true;
  });
  assert.doesNotMatch(calls[0].url, /stand-in|example/);
});

test("a rejected sign-in cannot expose the refresh token or cause a mutation", async () => {
  let attempts = 0;
  globalThis.fetch = async (url, init) => {
    attempts++;
    if (!(init.body instanceof URLSearchParams)) return Response.json({});
    const message = `Bad credentials: ${init.body.get("refresh_token")} ${init.body.get("client_secret")}`;
    return Response.json({ error_description: message }, { status: 400 });
  };
  await assert.rejects(g.mutate(id, [], { validateOnly: false }), (e) => {
    assert.equal(e.sent, false);
    assert.equal(e.retry, false);
    assert.doesNotMatch(e.message, /refresh-|example/);
    return true;
  });
  assert.equal(attempts, 1);
});

test("empty Google results and absent metrics are safe, and removed campaigns still count", async () => {
  for (const read of [g.customers, g.campaigns, g.adGroups, g.keywords, g.sharedNegatives, g.ads, g.campaignDays, g.conversionDays]) {
    assert.deepEqual(await read(id, range), []);
  }
  results({ campaign: { ...campaign, status: "REMOVED" }, segments: { date: range.start }, metrics: { costMicros: "3210000" } });
  const [row] = await g.campaignDays(id, range);
  assert.deepEqual([row.campaignId, row.cost, row.impressions, row.conversions], ["42", 3.21, 0, 0]);
  assert.match(calls.at(-1).body.query, /campaign.status IN .*'REMOVED'/);
  answer = () => Response.json({ results: [], nextPageToken: "same" });
  await assert.rejects(g.keywordIdeas(id, { keywords: ["boots"] }), /repeated a page token/);
});
