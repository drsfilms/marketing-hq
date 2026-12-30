// Offline tests: the whole app on an in-memory database, with a second one as the user's own, and a fake Google.
// No network, no money. Run: npm test
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { sql } from "kysely";
import { timing } from "@app/client";

process.env.PGLITE_DIR = "memory";
for (const name of ["DATABASE_URL", "SOURCE_DATABASE_URL", "GOOGLE_CREDENTIALS"]) delete process.env[name];
timing.second = 0;
const log = console.log;
console.log = () => {};
console.error = () => {};

const { addUtcDays, inclusiveDays, monday, percentChange, priorWindow, readWindow, utcToday } = await import("./dates");
const { parseCsv, readCsv } = await import("./sources/csv");
const { layoutOf } = await import("./types");

// ---- dates ----
{
  const today = utcToday();
  assert.deepEqual(readWindow(undefined, undefined), { start: addUtcDays(today, -29), end: today });
  assert.deepEqual(readWindow("2026-99-99", "2026-02-30"), { start: addUtcDays(today, -29), end: today }, "impossible dates fall back");
  assert.deepEqual(readWindow("2026-02-10", "2026-02-01"), { start: "2026-02-01", end: "2026-02-10" });
  assert.deepEqual(readWindow("2020-01-01", "2026-01-31"), { start: "2025-01-31", end: "2026-01-31" }, "366 days, the end stays");
  assert.equal(inclusiveDays("2025-01-31", "2026-01-31"), 366);
  assert.deepEqual(priorWindow("2026-03-01", "2026-03-31"), { start: "2026-01-29", end: "2026-02-28" });
  assert.deepEqual([monday("2026-03-01"), monday("2026-03-02")], ["2026-02-23", "2026-03-02"]);
  assert.deepEqual([percentChange(5, 0), percentChange(12, 10), percentChange(-5, -10)], [null, "+20%", "+50%"]);
  assert.deepEqual([layoutOf({ date: "d", group: "g" }), layoutOf({ date: "d", group: null }), layoutOf({ date: null, group: "g" })], ["A", "B", "C"]);
}

// ---- CSV ----
{
  assert.deepEqual(parseCsv('\uFEFF# report\n# 2026\n\na,b\r\n"x, ""y""\nz",2\n\n'), [["a", "b"], ['x, "y"\nz', "2"]]);
  assert.throws(() => parseCsv('a,b\n"x,1\n'), /never closed/);
  const types = (text: string) => readCsv(text).columns.map((c) => c.type);
  const first = (text: string) => readCsv(text).rows[0];
  const us = readCsv("Day,Spend,user_id,Zip,Name,Share\n1/31/2026,\"$1,234.50\",7,02134,Ann,12%\n2/1/2026,(20),8,10001,n/a,-");
  assert.deepEqual(us.columns.map((c) => c.type), ["date", "number", "id", "text", "text", "number"]);
  assert.deepEqual(us.rows, [["2026-01-31", 1234.5, 7, "02134", "Ann", 12], ["2026-02-01", -20, 8, "10001", "n/a", null]]);
  assert.deepEqual(first("a;b\n1.234,56;31.01.2026\n7;01.02.2026"), [1234.56, "2026-01-31"]);
  assert.deepEqual(first("a\tb\n1.234\t20260131"), [1.234, "2026-01-31"]);
  assert.deepEqual(readCsv("d\n03/04/2026\n25/04/2026").rows, [["2026-04-03"], ["2026-04-25"]], "one day above 12 decides the column");
  assert.match(readCsv("d\n03/04/2026\n05/06/2026").columns[0]!.note!, /month\/day\/year/);
  assert.deepEqual(readCsv("d\n2026-01-31T23:30:00-05:00\n2026-02-01").rows, [["2026-02-01"], ["2026-02-01"]], "a time zone counts, in UTC");
  assert.deepEqual(readCsv("d\n\"Jan 5, 2026\"\n6 February 2026").rows, [["2026-01-05"], ["2026-02-06"]]);
  assert.deepEqual(types("d\n2026-02-30"), ["text"], "an impossible date is not a date");
  assert.deepEqual(readCsv("n\n1\n2\n3\n4\n5\n6\n7\n8\n9\nTotal").columns, [{ name: "n", type: "text", note: "Text because of “Total”" }]);
  assert.deepEqual(readCsv("a,a,\n1,2,3").columns.map((c) => c.name), ["a", "a (2)", "Column 3"]);
  assert.deepEqual(types("n,m\n12345678901234567,1e3"), ["text", "number"]);
  assert.throws(() => readCsv("a,b\n1,2,3"), /Row 2 has more fields/);
  assert.throws(() => readCsv("a,b"), /rows below it/);
}

// ---- the app ----
const { handleApi, destroyDb, getDb, migrate } = await import("./index");
const { openPglite } = await import("./db/pglite");
const { readOnly } = await import("./sources/sql");
const { useSourceDb } = await import("./sources/postgres");
await migrate();
await migrate();

async function api(method: string, path: string, body?: unknown, status = 200): Promise<any> {
  const response = await handleApi(method, new URL(`http://app/api/${path}`), body);
  const data = await response.json();
  assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
  return data;
}

assert.deepEqual(await api("GET", "state"), { boards: [], google: false, database: false, datasets: [] });
assert.deepEqual(await api("GET", "busy"), { busy: false });
{
  const demo = await api("GET", "boards/sample");
  assert.equal(demo.board.layout, "A");
  assert.match(demo.about, /made-up numbers/);
  assert.deepEqual([demo.daily.length, demo.prior.length, demo.groups.length], [30, 30, 6]);
  assert.equal(demo.groups.reduce((n: number, g: any) => n + g.value, 0), demo.total, "the groups add up to the total");
  assert.equal(demo.matrix.reduce((n: number, g: any) => n + g.value, 0), demo.total);
  await api("POST", "boards", { source: "sample", table: "sample", measure: "sessions", date: "date" }, 400);
}

// ---- a CSV file: boards A, B and C ----
{
  // Another file whose first column is not a date: its rows must not reach the casts of the next one.
  await api("POST", "datasets", { name: "other", csv: "word,n\nhello,1\nworld,2" });
  const file = await api("POST", "datasets", { name: "ads.csv", csv: [
    "Day,Spend,Channel", "2026-03-01,10,Search", "2026-03-02,5.5,Search", "2026-03-02,4.5,Social", "2026-03-04,0,Social",
    "2026-03-09,30,", "2026-03-09,,Email", "2026-02-20,8,Search", "2026-04-01,99,Search",
  ].join("\n") });
  assert.deepEqual([file.rows, file.columns.map((c: any) => c.type)], [8, ["date", "number", "text"]]);
  const table = String(file.id);
  const board = await api("POST", "boards", { source: "csv", table, measure: "Spend", date: "Day", group: "Channel" });
  assert.deepEqual([board.name, board.layout], ["Spend by channel", "A"]);

  const a = await api("GET", `boards/${board.id}?start=2026-03-01&end=2026-03-10`);
  assert.deepEqual(a.daily, [{ day: "2026-03-01", value: 10 }, { day: "2026-03-02", value: 10 }, { day: "2026-03-04", value: 0 }, { day: "2026-03-09", value: 30 }], "missing days stay missing, a measured zero stays");
  assert.deepEqual(a.previous, { start: "2026-02-19", end: "2026-02-28" });
  assert.deepEqual([a.total, a.prior], [50, [{ day: "2026-02-20", value: 8 }]]);
  assert.deepEqual(a.groups, [{ label: "(none)", value: 30 }, { label: "Search", value: 15.5 }, { label: "Social", value: 4.5 }]);
  assert.deepEqual(a.matrix, [
    { label: "Search", week: "2026-02-23", value: 10 }, { label: "Search", week: "2026-03-02", value: 5.5 }, { label: "Social", week: "2026-03-02", value: 4.5 }, { label: "(none)", week: "2026-03-09", value: 30 },
  ]);
  assert.equal(a.about, "Sum of Spend in ads.csv (CSV file), by Day, grouped by Channel.");

  const none = await api("GET", `boards/${board.id}?start=2025-01-01&end=2025-01-05`);
  assert.deepEqual([none.daily, none.total, none.latest], [[], 0, "2026-04-01"], "an empty window says where the rows are");

  const b = await api("PUT", `boards/${board.id}`, { name: "Rows", source: "csv", table, measure: "*", date: "Day", group: "" });
  assert.equal(b.layout, "B");
  const rows = await api("GET", `boards/${board.id}?start=2026-03-01&end=2026-03-10`);
  assert.deepEqual([rows.total, rows.groups, rows.matrix], [6, [], []]);

  const c = await api("POST", "boards", { source: "csv", table, measure: "Spend", group: "Channel" });
  assert.equal(c.layout, "C");
  const all = await api("GET", `boards/${c.id}?start=2026-03-01`);
  assert.deepEqual([all.window, all.total, all.daily, all.groups[0]], [null, 157, [], { label: "Search", value: 122.5 }]);

  // What is refused.
  const bad = async (body: object, why: RegExp) => assert.match((await api("POST", "boards", { source: "csv", table, measure: "Spend", date: "Day", ...body }, 400)).error, why);
  await bad({ measure: "Nope" }, /no column “Nope”/);
  await bad({ measure: "Channel" }, /cannot be added up/);
  await bad({ measure: 'Spend") from x; drop table analytics_boards; --' }, /no column/);
  await bad({ date: "Spend" }, /cannot be the date/);
  await bad({ date: null }, /date column, a group, or both/);
  await bad({ source: "mysql" }, /Choose where/);
  await bad({ table: "" }, /Choose a table/);

  // A new version of the file keeps the boards, unless it lost a column they draw.
  assert.match((await api("PUT", `datasets/${table}`, { csv: "Day,Cost\n2026-03-01,1" }, 400)).error, /no column “Spend”/);
  assert.equal((await api("PUT", `datasets/${table}`, { csv: "Channel,Day,Spend\nSearch,2026-03-01,7" })).name, "ads.csv");
  assert.deepEqual((await api("GET", `boards/${c.id}`)).groups, [{ label: "Search", value: 7 }]);
  assert.match((await api("DELETE", `datasets/${table}`, undefined, 400)).error, /uses this file/);
  assert.deepEqual((await api("GET", "state")).datasets.map((d: any) => [d.name, d.boards]), [["ads.csv", ["Rows", "Spend by channel"]], ["other", []]]);
  for (const id of [board.id, c.id]) await api("DELETE", `boards/${id}`);
  await api("DELETE", `datasets/${table}`);
  assert.equal(Number((await sql<{ n: number }>`select count(*)::int as n from analytics_rows`.execute(getDb())).rows[0]!.n), 2);
  assert.match((await api("POST", "datasets", { csv: "PK\u0003\u0004\u0000" }, 400)).error, /not a text file/);
}

// ---- the user's own database ----
{
  const theirs = await openPglite<any>("memory");
  const run = (text: string) => sql.raw(text).execute(theirs);
  await run(`create schema "Odd ""one"""`);
  await run(`create table "Odd ""one"""."or""ders" ("paid at" timestamptz, "to""tal" numeric, "user_id" int, plan text, note jsonb)`);
  await run(`insert into "Odd ""one"""."or""ders" values
    ('2026-03-01 23:30:00-05', 10, 1, 'Pro', '{}'), ('2026-03-02 10:00:00+00', 20, 2, 'Free''; drop table x', '{}'), ('2026-03-03 00:00:00+00', 40, 3, null, '{}'), ('2026-03-04 00:00:00+00', null, 3, 'Pro', '{}')`);
  await run(`create table plain (d date, at timestamp, amount money, ok boolean)`);
  await run(`insert into plain values ('2026-03-31', '2026-03-31 23:59:59', '$12.50', true), ('2026-04-01', '2026-04-01 00:00:00', '$1.00', false)`);
  useSourceDb(theirs);

  const tables = await api("GET", "tables/postgres");
  assert.deepEqual(tables.map((t: any) => t.name).sort(), ['Odd "one".or"ders', "plain"]);
  const id = 'Odd "one".or"ders';
  const { fields, countable } = await api("GET", `fields/postgres?table=${encodeURIComponent(id)}`);
  assert.equal(countable, true);
  assert.deepEqual(fields.map((f: any) => [f.name, f.type]), [["paid at", "date"], ['to"tal', "number"], ["user_id", "id"], ["plan", "text"]], "an identifier is no measure, and jsonb is left out");
  const board = await api("POST", "boards", { name: "Orders", source: "postgres", table: id, measure: 'to"tal', date: "paid at", group: "plan" });
  const a = await api("GET", `boards/${board.id}?start=2026-03-02&end=2026-03-04`);
  assert.deepEqual(a.daily, [{ day: "2026-03-02", value: 30 }, { day: "2026-03-03", value: 40 }], "days are UTC, and a day without an amount has no value");
  assert.deepEqual(a.groups, [{ label: "(none)", value: 40 }, { label: "Free'; drop table x", value: 20 }, { label: "Pro", value: 10 }]);
  assert.equal(a.matrix.length, 3, "labels go in as parameters");
  const money = await api("POST", "boards", { source: "postgres", table: "public.plain", measure: "amount", date: "at" });
  assert.equal((await api("GET", `boards/${money.id}?start=2026-03-31&end=2026-03-31`)).total, 12.5, "the last day counts to its end");

  for (const table of ["pg_catalog.pg_authid", "nothing.here", 'plain"; drop table plain; --']) await api("POST", "boards", { source: "postgres", table, measure: "*", date: "d" }, 400);
  await assert.rejects(readOnly(theirs, (trx) => sql`insert into plain (d) values ('2026-01-01')`.execute(trx)), /read-only transaction/);
  assert.equal((await api("GET", "database")).canWrite, true);

  // The answer is kept for some minutes, and helps out when the database is away.
  await run("update plain set amount = '$99.00'");
  const path = `boards/${money.id}?start=2026-03-31&end=2026-03-31`;
  assert.equal((await api("GET", path)).total, 12.5);
  assert.equal((await api("GET", `${path}&fresh`)).total, 99);
  await run("drop table plain");
  const old = await api("GET", `${path}&fresh`);
  assert.deepEqual([old.total, /no table/.test(old.stale)], [99, true]);
  await getDb().deleteFrom("analytics_cache").execute();
  await api("GET", path, undefined, 400);
  useSourceDb(undefined);
  await theirs.destroy();
  assert.match((await api("GET", "tables/postgres", undefined, 400)).error, /SOURCE_DATABASE_URL/);
  for (const b of [board, money]) await api("DELETE", `boards/${b.id}`);
}

// ---- Google ----
{
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({ type: "service_account", client_email: "app@test.iam", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) });
  const asked: { url: string; body: any }[] = [];
  let down = false;
  const GA: Record<string, [string, number][]> = {
    date: [["20260309", 7], ["20260301", 100], ["20260227", 50]],
    sessionDefaultChannelGroup: [["Organic Search", 80], ["(not set)", 27]],
    "date,sessionDefaultChannelGroup": [["20260301|Organic Search", 80], ["20260301|(not set)", 20], ["20260309|(not set)", 7]],
  };
  const SC: Record<string, any[]> = {
    date: [{ keys: ["2026-03-01"], clicks: 5, impressions: 90 }, { keys: ["2026-03-02"], clicks: 1, impressions: 10 }],
    query: [{ keys: ["shoes"], clicks: 4, impressions: 20 }, { keys: ["boots"], clicks: 0, impressions: 60 }],
  };
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    if (url.startsWith("https://oauth2.googleapis.com/")) return Response.json({ access_token: "t" });
    const body = init.body ? JSON.parse(init.body) : null;
    asked.push({ url, body });
    if (down) return Response.json({ error: { message: "backend error" } }, { status: 403 });
    if (url.includes("accountSummaries")) return Response.json({ accountSummaries: [{ displayName: "Acme", propertySummaries: [{ property: "properties/42", displayName: "Shop" }] }] });
    if (url.endsWith("/sites")) return Response.json({ siteEntry: [{ siteUrl: "sc-domain:acme.test", permissionLevel: "siteFullUser" }] });
    if (url.includes(":runReport")) {
      const rows = GA[body.dimensions.map((d: any) => d.name).join(",")]!;
      return Response.json({ rows: rows.map(([keys, value]) => ({ dimensionValues: keys.split("|").map((v) => ({ value: v })), metricValues: [{ value: String(value) }] })) });
    }
    if (url.includes("/searchAnalytics/query")) return Response.json({ rows: SC[body.dimensions.join(",")] });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;

  assert.deepEqual(await api("GET", "tables/analytics"), [{ id: "properties/42", name: "Shop", about: "Acme" }]);
  const ga = await api("POST", "boards", { source: "analytics", table: "properties/42", measure: "sessions", date: "date", group: "sessionDefaultChannelGroup" });
  assert.equal(ga.name, "Sessions by channel");
  asked.length = 0;
  const path = `boards/${ga.id}?start=2026-03-01&end=2026-03-10`;
  const a = await api("GET", path);
  assert.deepEqual(a.daily, [{ day: "2026-03-01", value: 100 }, { day: "2026-03-09", value: 7 }]);
  assert.deepEqual([a.prior, a.total], [[{ day: "2026-02-27", value: 50 }], 107]);
  assert.deepEqual(a.matrix, [{ label: "Organic Search", week: "2026-02-23", value: 80 }, { label: "(not set)", week: "2026-02-23", value: 20 }, { label: "(not set)", week: "2026-03-09", value: 7 }]);
  assert.equal(a.about, "Sum of Sessions in Shop (Google Analytics), by Date (the property's time zone), grouped by Channel.");
  assert.deepEqual(asked[0]!.body.dateRanges, [{ startDate: "2026-02-19", endDate: "2026-03-10" }], "one question for both windows");
  const calls = asked.length;
  await Promise.all([api("GET", path), api("GET", path)]);
  assert.equal(asked.length, calls, "a second visit does not ask Google");
  down = true;
  assert.match((await api("GET", `${path}&fresh`)).stale, /Google/);
  assert.equal((await api("GET", `${path}&fresh`)).total, 107);
  down = false;
  assert.match((await api("POST", "boards", { source: "analytics", table: "properties/42", measure: "sessions", date: "date", group: "pagePath" }, 400)).error, /one of them is on several/);
  await api("POST", "boards", { source: "analytics", table: "properties/42", measure: "*", date: "date" }, 400);
  await api("POST", "boards", { source: "analytics", table: "properties/42", measure: "sessions", group: "country" }, 400);

  assert.deepEqual(await api("GET", "tables/search"), [{ id: "sc-domain:acme.test", name: "acme.test", about: "whole domain" }]);
  const sc = await api("POST", "boards", { source: "search", table: "sc-domain:acme.test", measure: "impressions", date: "date", group: "query" });
  asked.length = 0;
  const s = await api("GET", `boards/${sc.id}?start=2026-03-01&end=2026-03-10`);
  assert.deepEqual([s.total, s.groups], [100, [{ label: "boots", value: 60 }, { label: "shoes", value: 20 }]], "sorted by the measure, not by clicks");
  assert.deepEqual(asked.filter((x) => x.body.dimensionFilterGroups).map((x) => x.body.dimensionFilterGroups[0].filters[0].expression).sort(), ["boots", "shoes"]);
  assert.deepEqual([s.last, (await api("GET", `boards/${sc.id}`)).window.end], [addUtcDays(utcToday(), -3), addUtcDays(utcToday(), -3)], "the default window leaves out the days Google holds back");
}

for (const path of ["nothing", "boards/abc", "boards/99999", "boards/1/2", "tables/sample", "tables/constructor"]) await api("GET", path, undefined, 404);
await destroyDb();
log("ALL PASS");
