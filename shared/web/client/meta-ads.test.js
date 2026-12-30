// Offline. A stand-in for Graph records the actual requests, including every page and poll.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { CallError, timing } from "./index.js";
import * as meta from "./meta-ads.js";

const real = globalThis.fetch;
let calls, answer;
beforeEach(() => {
  timing.second = 0;
  calls = [];
  process.env.META_ACCESS_TOKEN = "stand-in";
  answer = () => Response.json({ data: [] });
  globalThis.fetch = async (url, init) => {
    const call = { url: new URL(url), ...init, body: init.body && JSON.parse(init.body) };
    calls.push(call);
    return answer(call, calls.length);
  };
});
afterEach(() => {
  globalThis.fetch = real;
  delete process.env.META_ACCESS_TOKEN;
  delete process.env.META_API_VERSION;
});

test("account ids and Graph paths are checked before sending", async () => {
  assert.equal(meta.account("act_0012"), "act_0012");
  assert.equal(meta.account(42), "act_42");
  assert.throws(() => meta.account("act_4/me"), CallError);
  for (const path of ["https://example.com", "/me", "abc/ads", "act_", "me2", "123/../me", "42/%2e%2e/me", "42?access_token=x"]) {
    await assert.rejects(meta.get(path), CallError);
  }
  await assert.rejects(meta.post("ads", {}), CallError);
  await assert.rejects(meta.remove("me/../5"), CallError);
  await assert.rejects(meta.get("me", { access_token: "x" }), CallError);
  assert.equal(meta.connected(), true);
  delete process.env.META_ACCESS_TOKEN;
  assert.equal(meta.connected(), false);
  await assert.rejects(meta.accounts(), { code: "NOT_CONNECTED" });
  assert.equal(calls.length, 0);
});

test("cursor paging keeps the original host, path and filters, with tokens only in headers", async () => {
  answer = (c, n) => Response.json({
    data: [{ id: String(n) }],
    paging: n < 3 ? { next: "https://elsewhere.invalid/other?access_token=leaked&after=two", ...(n === 1 && { cursors: { after: "one+/=" } }) }
      : { cursors: { after: "end" } },
  });
  assert.deepEqual(await meta.all("act_3/ads", { fields: "id", filtering: [{ field: "id" }] }), [{ id: "1" }, { id: "2" }, { id: "3" }]);
  assert.deepEqual(calls.map((c) => c.url.searchParams.get("after")), [null, "one+/=", "two"]);
  for (const { url, headers } of calls) {
    assert.equal(url.origin + url.pathname, "https://graph.facebook.com/v27.0/act_3/ads");
    assert.doesNotMatch(url.href, /access_token|stand-in|leaked/);
    assert.equal(headers.authorization, "Bearer stand-in");
    assert.equal(url.searchParams.get("fields"), "id");
    assert.deepEqual(JSON.parse(url.searchParams.get("filtering")), [{ field: "id" }]);
  }
  answer = () => Response.json({ data: [1, 2, 3], paging: { next: "unused" } });
  assert.deepEqual(await meta.all("me/adaccounts", {}, { max: 2 }), [1, 2]);
  assert.equal(calls.length, 4);
});

test("account and object lookups ask for status, timestamps, issues and creative id", async () => {
  process.env.META_API_VERSION = "v28.0";
  const a = { id: "act_3", name: "Shop", currency: "GBP", timezone_name: "Europe/London" };
  const ad = { id: "123", creative: { id: "4" }, effective_status: "DISAPPROVED", issues_info: [{ error_code: 4 }] };
  answer = (c) => Response.json(c.url.pathname.endsWith("/act_3") ? a : { data: [c.url.pathname.endsWith("/ads") ? ad : a] });
  assert.deepEqual(await meta.accounts(), [a]);
  assert.deepEqual(await meta.accountInfo("3"), a);
  await meta.campaigns("3");
  await meta.adSets("act_3");
  assert.deepEqual(await meta.ads("3"), [ad]);
  assert.deepEqual(calls.map((c) => c.url.pathname), [
    "/v28.0/me/adaccounts", "/v28.0/act_3", "/v28.0/act_3/campaigns", "/v28.0/act_3/adsets", "/v28.0/act_3/ads",
  ]);
  for (const c of calls.slice(2)) assert.match(c.url.searchParams.get("fields"), /effective_status,created_time,updated_time,issues_info/);
  assert.match(calls.at(-1).url.searchParams.get("fields"), /creative\{id\}/);
});

const range = { start: "2026-02-01", end: "2026-02-02" };
test("daily insights preserve breakdowns and turn strings and actions into numbers", async () => {
  answer = () => Response.json({ data: [{
    date_start: range.start, date_stop: range.start, country: "GB", campaign_id: "12", campaign_name: "Shop",
    spend: "21.60", impressions: "120", reach: "100", frequency: "1.2", clicks: "8", inline_link_clicks: "5",
    actions: [{ action_type: "purchase", value: "2" }, { action_type: "link_click", value: "5" }],
  }] });
  const rows = await meta.insights(3, { ...range, level: "campaign", days: true, breakdowns: ["country", "age"] });
  assert.deepEqual(rows, [{
    date: range.start, date_start: range.start, date_stop: range.start, country: "GB", campaign_id: "12", campaign_name: "Shop",
    spend: 21.6, impressions: 120, reach: 100, frequency: 1.2, clicks: 8, inline_link_clicks: 5, actions: { purchase: 2, link_click: 5 },
  }]);
  const q = calls[0].url.searchParams;
  assert.equal(q.get("time_increment"), "1");
  assert.equal(q.get("breakdowns"), "country,age");
  assert.deepEqual(JSON.parse(q.get("time_range")), { since: range.start, until: range.end });
  for (const level of ["account", "campaign", "adset", "ad"]) {
    await meta.insights(3, { ...range, level });
    assert.ok(calls.at(-1).url.searchParams.get("fields").includes(level + "_id"));
  }
  await assert.rejects(meta.insights(3, { ...range, level: "page" }), CallError);
  await assert.rejects(meta.insights(3, { ...range, end: "2026-02-30" }), CallError);
});

test("long ad reports start one job per 30 inclusive days, poll and page through results", async () => {
  let run = 0, polls;
  answer = ({ method, url }) => {
    if (method === "POST") {
      polls = 0;
      return Response.json({ report_run_id: String(++run) });
    }
    if (url.pathname.endsWith("/insights")) {
      const next = !url.searchParams.has("after");
      return Response.json({
        data: [{ ad_id: String(run), date_start: next ? "2026-01-01" : "2026-01-02", spend: "1.25" }],
        ...(next && { paging: { next: "https://example.com/?access_token=bad", cursors: { after: "more" } } }),
      });
    }
    return Response.json({ async_status: ++polls === 1 ? "Job Running" : "Job Completed" });
  };
  const rows = await meta.insights(3, { start: "2026-01-01", end: "2026-03-02", level: "ad", days: true });
  assert.deepEqual(rows.map((r) => r.ad_id), ["1", "1", "2", "2", "3", "3"]);
  assert.equal(rows[0].spend, 1.25);
  assert.deepEqual(rows[0].actions, {});
  const posts = calls.filter((c) => c.method === "POST");
  assert.deepEqual(posts.map((c) => c.body.time_range), [
    { since: "2026-01-01", until: "2026-01-30" }, { since: "2026-01-31", until: "2026-03-01" }, { since: "2026-03-02", until: "2026-03-02" },
  ]);
  assert.ok(posts.every((c) => c.body.level === "ad" && c.body.time_increment === 1));
  assert.deepEqual(calls.slice(0, 5).map((c) => c.url.pathname), [
    "/v27.0/act_3/insights", "/v27.0/1", "/v27.0/1", "/v27.0/1/insights", "/v27.0/1/insights",
  ]);
  assert.ok(calls.every((c) => !c.url.href.includes("access_token")));
});

test("a failed report stops polling", async () => {
  answer = (c, n) => Response.json(n === 1 ? { report_run_id: "12" } : { async_status: "Job Failed" });
  await assert.rejects(meta.insights(3, { ...range, end: "2026-04-15", level: "ad" }), /Job Failed/);
  assert.equal(calls.length, 2);
});

const refusal = (code, status = 400) => Response.json({ error: { code, message: "Invalid parameter", error_user_msg: "Ad set is full" } }, { status });

test("rate limits back off on reads, and high usage on either header slows the next request", async (t) => {
  const waits = [];
  timing.second = 1000;
  t.mock.method(globalThis, "setTimeout", (done, ms) => { waits.push(ms); done(); });
  answer = (c, n) => n <= 3 ? refusal([4, 17, 80014][n - 1]) : Response.json({ id: "1" });
  assert.deepEqual(await meta.get("1"), { id: "1" });
  assert.deepEqual(waits, [3000, 6000, 12000]);
  for (const headers of [
    { "x-business-use-case-usage": JSON.stringify({ 3: [{ call_count: 91 }] }) },
    { "x-app-usage": JSON.stringify({ total_cputime: 95 }) },
    { "x-app-usage": JSON.stringify({ total_time: 90 }) },
  ]) {
    answer = () => Response.json({}, { headers });
    await meta.get("1");
  }
  assert.deepEqual(waits.slice(3), [60000, 60000]);
  for (const code of [32, 613, 80000, 80009]) {
    answer = () => refusal(code);
    await assert.rejects(meta.get("1"), { retry: true, code: String(code) });
  }
  answer = () => refusal(80015);
  await assert.rejects(meta.get("1"), { retry: false });
});

test("writes are sent once, with unknown outcome on a loss, and the human reason on a refusal", async () => {
  for (const write of [() => meta.post("act_1/ads", { status: "PAUSED" }), () => meta.remove("2")]) {
    const before = calls.length;
    answer = () => { throw new Error("lost"); };
    await assert.rejects(write(), { sent: null, retry: false });
    answer = () => refusal(4, 503);
    await assert.rejects(write(), { sent: null, retry: false, providerStatus: 503 });
    answer = () => refusal(4);
    await assert.rejects(write(), { sent: false, retry: false, message: /Ad set is full/ });
    for (const unclear of [() => refusal(100, 408), () => refusal(2)]) {
      answer = unclear;
      await assert.rejects(write(), { sent: null, retry: false });
    }
    assert.equal(calls.length - before, 5);
  }
  assert.deepEqual(calls[0].body, { status: "PAUSED" });
  assert.equal(calls.at(-1).method, "DELETE");
});

test("no token in Graph errors, paging links, or a cursor sent back as a parameter", async () => {
  process.env.META_ACCESS_TOKEN = "sample/+token";
  answer = () => Response.json({ error: {
    error_user_msg: "Refused sample/+token and sample%2F%2Btoken at ?access_token=other-token&limit=2",
  } }, { status: 400 });
  await assert.rejects(meta.get("me"), (e) => {
    assert.match(e.message, /Refused/);
    assert.doesNotMatch(e.message, /sample|other-token/);
    return true;
  });
  answer = () => Response.json({ data: [], paging: {
    next: "https://graph.facebook.com/me?access_token=sample%2F%2Btoken&after=second",
    previous: "https://graph.facebook.com/me?before=first&access_token=other-token",
  } });
  const { paging } = await meta.get("me");
  assert.doesNotMatch(JSON.stringify(paging), /access_token|sample|other-token/);
  assert.equal(new URL(paging.next).searchParams.get("after"), "second");
  await assert.rejects(meta.get("me", { after: "sample/+token" }), CallError);
  await assert.rejects(meta.get("me", { after: "abc&access_token=other-token" }), CallError);
  assert.equal(calls.length, 2);
});

test("Graph reads cannot override the method, and pagination handles empty and repeated answers", async () => {
  await assert.rejects(meta.get("123", { method: "DELETE" }), CallError);
  await assert.rejects(meta.all("123", { _method: "POST" }), CallError);
  assert.equal(calls.length, 0);
  assert.deepEqual(await meta.insights("42", range), []);
  answer = () => Response.json({});
  assert.deepEqual(await meta.ads("42"), []);
  answer = () => Response.json({ data: [], paging: { next: "more", cursors: { after: "again" } } });
  await assert.rejects(meta.all("123/ads", { after: "again" }), /repeated/);
  assert.equal(calls.length, 3);
});
