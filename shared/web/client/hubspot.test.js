// Offline: node --test. A stand-in for HubSpot answers like the real API.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import * as h from "./hubspot.js";
import { timing } from "./index.js";

timing.second = 0;
const real = globalThis.fetch;
let calls, n = 0;
function hubspot(answer) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(url), call = { path: u.pathname, query: Object.fromEntries(u.searchParams), method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) };
    calls.push(call);
    const a = answer(call, calls.length);
    return a instanceof Response ? a : Response.json(a);
  };
}
beforeEach(() => { process.env.HUBSPOT_TOKEN = `pat-test-${n++}`; });
afterEach(() => { globalThis.fetch = real; delete process.env.HUBSPOT_TOKEN; });
const row = (id, properties = {}) => ({ id: String(id), properties, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-02-01T00:00:00Z", archived: false });

test("nothing is asked without a token", async () => {
  delete process.env.HUBSPOT_TOKEN;
  hubspot(() => ({}));
  assert.equal(h.connected(), false);
  await assert.rejects(h.owners(), { code: "NOT_CONNECTED", fatal: true });
  assert.equal(calls.length, 0);
});

test("a whole object is listed page by page, with its links", async () => {
  hubspot((c) => c.path.endsWith("/batch/read")
    ? { status: "COMPLETE", results: c.body.inputs.filter((i) => i.id !== "3").map((i) => ({ from: { id: i.id }, to: [{ toObjectId: Number(i.id) * 10, associationTypes: [] }, { toObjectId: Number(i.id) * 10, associationTypes: [] }] })) }
    : c.query.after ? { results: [row(3)] } : { results: [row(1, { domain: "a.com" }), row(2)], paging: { next: { after: "3" } } });
  const all = await h.records("companies", { properties: ["domain", "name"], links: ["contacts"] });
  assert.deepEqual(all.map((r) => [r.id, r.links.contacts]), [["1", ["10"]], ["2", ["20"]], ["3", []]]);
  assert.equal(all[0].properties.domain, "a.com");
  assert.equal(calls[0].path, "/crm/objects/2026-09/companies");
  assert.deepEqual(calls[0].query, { limit: "100", properties: "domain,name" });
  assert.match(calls[0].headers.authorization, /^Bearer pat-test/);
  assert.equal(calls[1].path, "/crm/associations/2026-09/companies/contacts/batch/read");
});

test("a search goes past 10,000 records by id, not by cursor", async () => {
  const total = 450;
  hubspot((c) => {
    const last = Number(c.body.filterGroups[0].filters.at(-1).value);
    return { total, results: Array.from({ length: Math.min(200, total - last) }, (_, i) => row(last + i + 1)), paging: { next: { after: "200" } } };
  });
  const got = await h.records("contacts", { since: "2026-12-01T00:00:00Z", properties: ["email"] });
  assert.equal(new Set(got.map((r) => r.id)).size, total);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].body.filterGroups[0].filters, [
    { propertyName: "lastmodifieddate", operator: "GTE", value: String(Date.parse("2026-12-01T00:00:00Z")) },
    { propertyName: "hs_object_id", operator: "GT", value: "200" },
  ]);
  assert.equal(calls[0].body.after, undefined);
});

test("other objects have another name for the change date", async () => {
  hubspot(() => ({ total: 0, results: [] }));
  assert.deepEqual(await h.records("deals", { since: 1000 }), []);
  assert.equal(calls[0].body.filterGroups[0].filters[0].propertyName, "hs_lastmodifieddate");
  await assert.rejects(h.records("deals", { since: "soon" }), /not a date/);
});

test("links that do not fit in one answer are read on", async () => {
  hubspot((c) => c.body.inputs[0].after
    ? { results: [{ from: { id: "1" }, to: [{ toObjectId: 12 }] }] }
    : { results: [{ from: { id: "1" }, to: [{ toObjectId: 11 }], paging: { next: { after: "x" } } }, { from: { id: "2" }, to: [] }] });
  assert.deepEqual([...(await h.linked("companies", "notes", ["1", 2, "2"]))], [["1", ["11", "12"]]]);
  assert.deepEqual(calls[0].body.inputs, [{ id: "1" }, { id: "2" }]);
});

test("won deals bring the ids of their contacts", async () => {
  hubspot((c) => c.path.endsWith("/search")
    ? { results: [row(7, { amount: "900", hs_is_closed_won: "true", hs_is_closed_lost: "false" })] }
    : { results: [{ from: { id: "7" }, to: [{ toObjectId: c.path.includes("contacts") ? 70 : 700 }] }] });
  const [d] = await h.deals({ won: true, closedSince: 5, properties: ["utm"] });
  assert.equal(d.won, true);
  assert.equal(d.lost, false);
  assert.deepEqual(d.links, { contacts: ["70"], companies: ["700"] });
  assert.deepEqual(calls[0].body.filterGroups[0].filters.map((f) => [f.propertyName, f.value]), [["hs_is_closed_won", "true"], ["closedate", "5"], ["hs_object_id", "0"]]);
  assert.ok(calls[0].body.properties.includes("utm") && calls[0].body.properties.includes("closedate"));
});

test("records are read by id or by email, 100 at a time", async () => {
  hubspot((c) => ({ status: "COMPLETE", results: c.body.inputs.map((i) => row(i.id)) }));
  assert.equal((await h.read("contacts", Array.from({ length: 101 }, (_, i) => `p${i}@a.com`), { idProperty: "email", properties: ["email"] })).length, 101);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.idProperty, "email");
  assert.deepEqual(await h.read("contacts", []), []);
  assert.equal(calls.length, 2);
});

test("owners come with their teams, former ones as inactive", async () => {
  hubspot((c) => ({ results: c.query.archived ? [{ id: 2, email: "b@a.com", archived: true }] : [{ id: 1, firstName: "Ana", lastName: "Li", email: "a@a.com", archived: false, teams: [{ id: 9, name: "Sales", primary: true }] }] }));
  assert.deepEqual(await h.owners(), [
    { id: "1", name: "Ana Li", email: "a@a.com", active: true, teams: [{ id: "9", name: "Sales" }] },
    { id: "2", name: null, email: "b@a.com", active: false, teams: [] },
  ]);
});

test("pipelines are in order and tell won from lost", async () => {
  hubspot(() => ({ results: [{ id: "default", label: "Sales", displayOrder: 0, stages: [
    { id: "closedwon", label: "Won", displayOrder: 2, metadata: { probability: "1.0" } }, { id: "new", label: "New", displayOrder: 1, metadata: { probability: "0.2" } }] }] }));
  assert.deepEqual((await h.pipelines())[0].stages, [{ id: "new", label: "New", probability: 0.2 }, { id: "closedwon", label: "Won", probability: 1 }]);
});

test("form submissions stop at the day asked for", async () => {
  const s = (id, at) => ({ conversionId: id, submittedAt: at, pageUrl: "https://a.com/x", values: [{ name: "email", value: " A@B.com " }, { name: "use", value: "one" }, { name: "use", value: "two" }] });
  hubspot((c) => c.query.after ? { results: [s("c", 100), s("d", 50)], paging: { next: { after: "z" } } } : { results: [s("a", 300), s("b", 200)], paging: { next: { after: "y" } } });
  const got = await h.submissions("form-1", { since: 100 });
  assert.deepEqual(got.map((x) => x.id), ["a", "b", "c"]);
  assert.equal(got[0].email, "a@b.com");
  assert.equal(got[0].values.use, "one;two");
  assert.equal(calls.length, 2);
});

test("a custom property can be looked up, once", async () => {
  hubspot(() => ({ results: [{ name: "score", label: "Score", type: "number", fieldType: "number" }, { name: "old", archived: true }] }));
  await h.fields("contacts");
  assert.deepEqual(await h.fields("contacts"), [{ name: "score", label: "Score", type: "number", options: [] }]);
  assert.equal(calls.length, 1);
});

test("a rate limit is waited out; a missing scope is not", async () => {
  hubspot((_, i) => i === 1 ? Response.json({ status: "error", message: "secondly limit", errorType: "RATE_LIMIT" }, { status: 429 }) : { results: [] });
  assert.deepEqual(await h.pipelines(), []);
  assert.equal(calls.length, 2);
  hubspot(() => Response.json({ status: "error", message: "This app hasn't been granted all required scopes", category: "MISSING_SCOPES" }, { status: 403 }));
  await assert.rejects(h.pipelines(), (e) => e.fatal && /lacks a scope/.test(e.message));
  assert.equal(calls.length, 1);
});
