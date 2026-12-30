import { TEST_COMPANY } from "./setup";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql, type Kysely } from "kysely";
import type { Services } from "../src/services";
import type { Database } from "../src/db/types";
import { hubspotStep } from "../src/tam/account-requests";
import { syncCallIntel } from "../src/tam/call-intel";
import { hubspotTime } from "../src/tam/crm-lifecycle";
import { refreshCrm } from "../src/tam/factors";
import { hubspotFirmographics } from "../src/tam/factors-gate";
import { hnum, htime, hubspotReady, hubspotSynced, isCallNote, setHubspotConfigForTest } from "../src/tam/hubspot";
import { hubspotSyncState, syncHubspot } from "../src/tam/hubspot-sync";
import { checkChampions } from "../src/tam/money-titles";
import { collectHubspot } from "../src/tam/prospect-sources";
import { syncSignups } from "../src/tam/signups";
import { count, freshDb } from "./helpers";
import { company, fakeHubspot, seedHubspot, type Portal } from "./hubspot-seed";

const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
const RIVAL = TEST_COMPANY.competitors![0];
const call = "Notes: https://app.fireflies.ai/view/abc";
const paidNothing = {} as Services; // any paid call would throw on this

let db: Kysely<Database>;
let drop: () => Promise<void>;
before(async () => { ({ db, drop } = await freshDb("hubspot")); });
after(async () => drop());
beforeEach(async () => {
  setHubspotConfigForTest({ min_companies: 1, signup_form_id: "form-1", call_notes: { exclude_markers: ["AI RESEARCH"] } });
  await sql`truncate hs_company, hs_deal, hs_contact, hs_note, hs_link, hs_submission, crm_owners, accounts cascade`.execute(db);
  await db.deleteFrom("app_settings").where("key", "=", "hubspot_sync").execute();
});

const portal = (): Portal => ({
  owners: [{ id: "9", name: "Ana B", email: "ana@x.com", active: true, teams: [{ id: "t1", name: "Sales" }] }],
  pipelines: [{ id: "p1", label: "Sales" }],
  companies: [company("1", "a.com", { name: "A", lifecyclestage: "lead", business_segment: "saas" }, at(40)), company("2", "b.com", { name: "" }, at(40)), company("3", "c.com", {}, at(40))],
  deals: [{ id: "d1", companies: ["1", "2"], props: { dealname: "Deal \u0000one \ud800", pipeline: "p1" } }, { id: "d2", companies: [], props: { dealname: "Two" } }],
  notes: [
    { id: "n1", at: at(30), companies: ["1"], props: { hs_timestamp: at(30), hs_note_body: call } },
    { id: "n2", at: at(30), companies: ["1"], props: { hs_timestamp: at(30), hs_note_body: `AI Research ${call}` } },
    { id: "n3", at: at(30), companies: ["1"], props: { hs_timestamp: at(30), hs_note_body: "Left a voicemail" } },
    { id: "n4", at: at(900), companies: ["1"], props: { hs_timestamp: at(900), hs_note_body: call } },
  ],
  contacts: [
    { id: "k1", at: at(30), companies: ["1"], props: { email: "Li@a.com", hs_linkedin_url: "https://linkedin.com/in/li" } },
    { id: "k2", at: at(30), companies: ["2"], props: { email: "sign@b.com", hs_linkedin_url: null } },
    { id: "k3", at: at(30), companies: ["2"], props: { email: "nobody@b.com", hs_linkedin_url: null } },
  ],
  submissions: [{ id: "s1", at: Date.now() - 20 * DAY, email: "Sign@b.com" }, { id: "s2", at: Date.now() - 10 * DAY, email: "sign@b.com" }, { id: "s3", at: Date.now() - 9 * DAY, email: null }],
  custom: { deals: ["competitor_used"] },
});
const ids = async (t: "hs_company" | "hs_deal" | "hs_note" | "hs_contact") => (await db.selectFrom(t).select("id").orderBy("id").execute()).map((r) => r.id);
const links = async () => (await db.selectFrom("hs_link").selectAll().orderBy("from_id").orderBy("company_id").execute()).map((l) => `${l.from_type} ${l.from_id}→${l.company_id}`);

describe("HubSpot sync", () => {
  it("first daily run copies what is needed and nothing else", async () => {
    assert.equal(await hubspotSynced(db), false);
    const src = fakeHubspot(portal());
    const r = await syncHubspot(db, { mode: "daily", source: src });
    assert.deepEqual(r.failed, []);
    assert.deepEqual(await ids("hs_company"), ["1", "2", "3"]);
    assert.deepEqual(await ids("hs_deal"), ["d1", "d2"]);
    assert.deepEqual(await ids("hs_note"), ["n1"]); // not the AI write-up, the voicemail or the one from before the look-back
    assert.deepEqual(await ids("hs_contact"), ["k1", "k2"]); // a LinkedIn URL, a sign-up
    assert.deepEqual(await links(), ["deal d1→1", "deal d1→2", "contact k1→1", "contact k2→2", "note n1→1"]);
    const a = await db.selectFrom("hs_company").select("properties").where("id", "in", ["1", "2"]).orderBy("id").execute();
    assert.deepEqual(a.map((x) => x.properties), [{ domain: "a.com", name: "A", lifecyclestage: "lead", business_segment: "saas" }, { domain: "b.com" }]); // empty = left out
    assert.equal((await db.selectFrom("hs_deal").select("properties").where("id", "=", "d1").executeTakeFirstOrThrow()).properties.dealname, "Deal one \ufffd");
    const o = await db.selectFrom("crm_owners").select(["name", "team_ids"]).executeTakeFirstOrThrow();
    assert.deepEqual([o.name, o.team_ids], ["Ana B", ["t1"]]);
    const state = await hubspotSyncState(db);
    assert.deepEqual([state.pipelines, state.teams], [{ p1: "Sales" }, { t1: "Sales" }]);
    assert.equal(r.submissions?.stored, 3);
    assert.equal(await hubspotSynced(db), true);
    assert.equal(await hubspotReady(db), true);
    // Company ids of notes are asked for the kept one only.
    assert.ok(src.calls.includes("linked notes 1"));
  });

  it("asks only for custom properties the account has, and names the missing ones", async () => {
    const r = await syncHubspot(db, { mode: "daily", source: fakeHubspot(portal()) });
    assert.ok(r.missing.includes("deals.missing_integration") && r.missing.includes("companies.enrich_status") && r.missing.includes("contacts.competitor_used"));
    assert.ok(!r.missing.includes("deals.competitor_used") && !r.missing.includes("companies.business_segment"));
  });

  it("hourly reads owners and changed companies only; a repeat changes nothing", async () => {
    const src = fakeHubspot(portal());
    await syncHubspot(db, { mode: "daily", source: src });
    src.portal.companies![0] = company("1", "a.com", { lifecyclestage: "customer" }, at(0));
    src.portal.companies!.splice(2, 1); // deleted in HubSpot: an hourly run cannot know
    src.calls.length = 0;
    const r = await syncHubspot(db, { mode: "hourly", source: src });
    assert.deepEqual(src.calls, ["owners", "fields companies", "pages companies since"]);
    assert.deepEqual(r.companies, { read: 1, stored: 3, removed: 0 });
    const p = (await db.selectFrom("hs_company").select("properties").where("id", "=", "1").executeTakeFirstOrThrow()).properties;
    assert.deepEqual(p, { domain: "a.com", lifecyclestage: "customer" }); // the emptied name is gone too
    const again = await syncHubspot(db, { mode: "hourly", source: src });
    assert.deepEqual(again.companies, { read: 1, stored: 3, removed: 0 });
  });

  it("the very first hourly run reads every company", async () => {
    const src = fakeHubspot(portal());
    assert.equal((await syncHubspot(db, { mode: "hourly", source: src })).companies.stored, 3);
    assert.ok(src.calls.includes("pages companies"));
  });

  it("later daily runs: deleted records go, moved links follow, the rest is read since last time", async () => {
    const src = fakeHubspot(portal());
    await syncHubspot(db, { mode: "daily", source: src });
    src.portal.companies!.splice(2, 1);
    src.portal.deals = [{ id: "d1", companies: ["2"], props: { dealname: "One" } }];
    src.portal.notes![0] = { id: "n1", at: at(0), companies: ["1"], props: { hs_note_body: "no longer a call" } };
    src.portal.notes!.push({ id: "n5", at: at(0), companies: ["2"], props: { hs_timestamp: at(0), hs_note_body: call } });
    src.calls.length = 0;
    const r = await syncHubspot(db, { mode: "daily", source: src });
    assert.deepEqual([r.companies.removed, r.deals!.removed, r.notes!.removed, r.contacts!.removed], [1, 1, 1, 0]);
    assert.deepEqual(await ids("hs_note"), ["n5"]);
    assert.deepEqual(await links(), ["deal d1→2", "contact k1→1", "contact k2→2", "note n5→2"]);
    for (const c of ["pages notes since", "pages contacts since hs_linkedin_url", "submissions since", "read contacts 1"]) assert.ok(src.calls.includes(c), c);
    assert.ok(!src.calls.some((c) => c.startsWith("read notes")));
    const n = await count(db, "hs_submission");
    await syncHubspot(db, { mode: "daily", source: src });
    assert.equal(await count(db, "hs_submission"), n);
  });

  it("once a week stored notes and contacts are checked for deletions", async () => {
    const src = fakeHubspot(portal());
    src.portal.notes!.push({ id: "n6", at: at(20), companies: ["2"], props: { hs_timestamp: at(20), hs_note_body: call } });
    src.portal.contacts!.push({ id: "k4", at: at(20), companies: ["2"], props: { email: "x@b.com", hs_linkedin_url: "https://linkedin.com/in/x" } });
    await syncHubspot(db, { mode: "daily", source: src });
    src.portal.notes = src.portal.notes!.filter((n) => n.id !== "n1");
    src.portal.contacts = src.portal.contacts!.filter((c) => c.id !== "k1");
    await syncHubspot(db, { mode: "daily", source: src });
    assert.ok((await ids("hs_note")).includes("n1") && (await ids("hs_contact")).includes("k1"));
    await sql`update app_settings set value = value || ${JSON.stringify({ notes_checked_at: at(8), contacts_checked_at: at(8) })}::jsonb where key = 'hubspot_sync'`.execute(db);
    await syncHubspot(db, { mode: "daily", source: src });
    assert.deepEqual([await ids("hs_note"), await ids("hs_contact")], [["n6"], ["k2", "k4"]]);
  });

  it("removes nothing when a pass gives less than half of what is stored", async () => {
    const src = fakeHubspot(portal());
    await syncHubspot(db, { mode: "daily", source: src });
    src.portal.companies = [src.portal.companies![0]];
    src.portal.deals = [];
    const r = await syncHubspot(db, { mode: "daily", source: src });
    assert.deepEqual([r.companies.removed, r.companies.stored, r.deals!.removed, r.deals!.stored], [0, 3, 0, 2]);
    assert.equal(r.warnings.length, 2);
  });

  it("a part that fails is reported, keeps its data and starts from the same place next time", async () => {
    const src = fakeHubspot(portal());
    await syncHubspot(db, { mode: "daily", source: src });
    const before = (await hubspotSyncState(db)).notes_at;
    src.fail = "notes";
    const r = await syncHubspot(db, { mode: "daily", source: src });
    assert.match(r.failed[0], /^notes: .*down/);
    assert.equal((await hubspotSyncState(db)).notes_at, before);
    assert.deepEqual([await ids("hs_note"), r.contacts!.stored], [["n1"], 2]);
    src.fail = "companies";
    await assert.rejects(syncHubspot(db, { mode: "daily", source: src }), /down/);
  });

  it("other call_notes settings pick the notes again", async () => {
    const src = fakeHubspot(portal());
    await syncHubspot(db, { mode: "daily", source: src });
    setHubspotConfigForTest({ call_notes: { exclude_markers: [], first_sync_days: 1000 } });
    await syncHubspot(db, { mode: "daily", source: src });
    assert.deepEqual(await ids("hs_note"), ["n1", "n2", "n4"]);
    setHubspotConfigForTest({ call_notes: { host: "zoom.example" } });
    await syncHubspot(db, { mode: "daily", source: src });
    assert.deepEqual(await ids("hs_note"), []);
  });
});

describe("HubSpot queries", () => {
  it("reads times and numbers, and ignores text that is neither", async () => {
    assert.equal(hubspotTime("2026-10-01"), Date.UTC(2026, 9, 1));
    assert.equal(hubspotTime("2026-10-01T10:00:00Z"), Date.UTC(2026, 9, 1, 10));
    assert.equal(hubspotTime("2026-10-01 10:00:00"), Date.UTC(2026, 9, 1, 10));
    assert.deepEqual([hubspotTime("1970-01-01T00:00:00Z"), hubspotTime(""), hubspotTime("soon")], [null, null, null]);
    assert.ok(isCallNote("x HTTPS://APP.FIREFLIES.AI/y") && !isCallNote(null));
    const rows = (await sql<{ n: number | null; t: Date | null }>`select ${sql.raw(hnum("v"))} as n, ${sql.raw(htime("v"))} as t from
      (values (1, '{"v":"1500000.5"}'::jsonb), (2, '{"v":"$2M"}'), (3, '{"v":"2026-10-01T10:00:00.123Z"}'), (4, '{"v":"2026-10-01"}'), (5, '{}'), (6, '{"v":"1.2E7"}')) x(k, properties) order by k`.execute(db)).rows;
    assert.deepEqual(rows.map((r) => r.n), [1500000.5, null, null, null, null, 12000000]);
    assert.deepEqual(rows.map((r) => r.t?.getUTCDate() ?? null), [null, null, 1, 1, null, null]);
  });

  it("firmographics, touch state, the HubSpot source and the account step", async () => {
    const token = process.env.HUBSPOT_TOKEN;
    process.env.HUBSPOT_TOKEN = "test";
    await assert.rejects(hubspotFirmographics(db, ["shop.com"]), /not been read/); // customers would look unknown
    if (token === undefined) delete process.env.HUBSPOT_TOKEN; else process.env.HUBSPOT_TOKEN = token;
    assert.equal((await hubspotFirmographics(db, ["shop.com"])).size, 0);
    assert.equal(await collectHubspot(db), 0);

    await seedHubspot(db, { companies: [
      company("1", "Shop.com", { name: "Shop", industry: "RETAIL", annualrevenue: "5000000", numberofemployees: "120", country: "Canada", business_segment: "ecommerce", hs_num_open_deals: "2", notes_last_contacted: "2026-09-01T00:00:00Z", lifecyclestage: "lead", hs_lastmodifieddate: "2026-10-01T00:00:00Z", linkedin_company_page: "https://www.linkedin.com/company/shop" }),
      company("2", "https://www.soft.com", { industry: "COMPUTER_SOFTWARE", annualrevenue: "2000000" }),
      company("3", "cust.com", { industry: "RETAIL", annualrevenue: "2000000", lifecyclestage: "customer" }),
      company("4", "part.com", { industry: "RETAIL", annualrevenue: "2000000", type: "PARTNER" }),
      company("5", "bank.com", { industry: "BANKING", annualrevenue: "2000000" }),
      company("6", "tiny.com", { industry: "RETAIL", annualrevenue: "unknown" }),
    ] });
    const f = await hubspotFirmographics(db, ["shop.com", "cust.com", "part.com"]);
    assert.deepEqual(f.get("shop.com"), { id: "1", segment: "ecommerce", name: "Shop", country: "Canada", state: null, industry: "retail", employees: 120, revenue: 5000000, excluded: null });
    assert.deepEqual([f.get("cust.com")!.excluded, f.get("part.com")!.excluded], ["already a customer (HubSpot)", "HubSpot partner"]);

    assert.equal(await collectHubspot(db), 2);
    const c = await db.selectFrom("prospect_candidates").select(["domain", "source_ref"]).orderBy("domain").execute();
    assert.deepEqual(c.map((x) => x.domain), ["shop.com", "soft.com"]);

    await db.insertInto("factors_domains").values({ domain: "shop.com" } as never).execute();
    assert.equal(await refreshCrm(db, ["shop.com"]), 1);
    const fd = await db.selectFrom("factors_domains").select(["crm_lifecycle", "crm_open_deals", "crm_last_contacted"]).executeTakeFirstOrThrow();
    assert.deepEqual([fd.crm_lifecycle, fd.crm_open_deals, new Date(fd.crm_last_contacted!).toISOString()], ["Identified", 2, "2026-09-01T00:00:00.000Z"]);

    const acc = await db.insertInto("accounts").values({ domain: "shop.com" }).returning("id").executeTakeFirstOrThrow();
    const step = await hubspotStep(db, acc.id, "shop.com");
    assert.deepEqual([step.status, step.found], ["done", ["HubSpot company 1"]]);
    const after = await db.selectFrom("accounts").select(["crm_company_id"]).where("id", "=", acc.id).executeTakeFirstOrThrow();
    assert.equal(after.crm_company_id, "1");
    assert.equal((await hubspotStep(db, acc.id, "none.com")).status, "nothing_found");
  });

  it("sign-ups match by email, take the newest submission and the product's fields", async () => {
    setHubspotConfigForTest({ signup_form_id: "form-1", signup_fields: { score: { property: "sources" }, flag: { property: "activated" } } });
    await db.insertInto("accounts").values([{ domain: "b.com" }, { domain: "old.com", app_score: 3 } as never]).execute();
    const p = portal();
    p.contacts![1].props = { ...p.contacts![1].props, firstname: "Sam", jobtitle: "CMO", sources: "4", activated: "true" };
    p.contacts!.push({ id: "k9", companies: [], props: { email: "new@fresh.io" } });
    p.submissions!.push({ id: "s9", at: Date.now() - DAY, email: "new@fresh.io" });
    await seedHubspot(db, p);
    const r = await syncSignups(db);
    assert.deepEqual([r.signupContacts, r.matchedAccounts, r.queuedForGate, r.cleared], [2, 1, 1, 1]);
    const a = await db.selectFrom("accounts").select(["signup_name", "signup_email", "app_score", "app_flag", "signup_at"]).where("domain", "=", "b.com").executeTakeFirstOrThrow();
    assert.deepEqual([a.signup_name, a.signup_email, a.app_score, a.app_flag], ["Sam", "sign@b.com", 4, true]);
    assert.equal(new Date(a.signup_at!).toISOString().slice(0, 10), at(10).slice(0, 10));
  });

  it("call intel gathers notes, deals, contacts and lost deals of companies that are not customers", async () => {
    setHubspotConfigForTest({ sales_pipeline_label: "Sales" });
    await db.insertInto("accounts").values([{ domain: "a.com" }, { domain: "b.com" }]).execute();
    const p = portal();
    p.companies!.push(company("7", "cust.com", { lifecyclestage: "customer" }));
    p.notes!.push({ id: "n7", at: at(3), companies: ["7"], props: { hs_timestamp: at(3), hs_note_body: call } }, { id: "n8", at: at(3), companies: ["2", "1"], props: { hs_timestamp: at(3), hs_note_body: call } });
    p.pipelines!.push({ id: "p2", label: "Partners" });
    const lost = { hs_is_closed_lost: "true", closed_lost_reason: "Too expensive", hs_v2_date_entered_closedlost: at(2) };
    p.deals!.push(
      { id: "l1", companies: ["2"], props: { ...lost, dealname: "Lost", pipeline: "p1", amount: "1200" } },
      { id: "l2", companies: ["2"], props: { ...lost, pipeline: "p2" } }, // another pipeline
      { id: "l3", companies: ["7"], props: { ...lost, pipeline: "p1" } }, // a customer
      { id: "l4", companies: ["2"], props: { ...lost, pipeline: "p1", hs_v2_date_entered_closedlost: at(90) } }, // too long ago
      { id: "h1", companies: ["1"], props: { how_did_you_hear: `Moving from ${RIVAL.name}`, createdate: at(5) } },
    );
    p.contacts!.push({ id: "k5", companies: ["1"], props: { competitor_used: RIVAL.name, createdate: at(5) } });
    await seedHubspot(db, p);
    const r = await syncCallIntel(db, { maxUsd: 0 });
    assert.deepEqual(r.fetched, { note: 1, deal_cc: 1, contact_tool: 1, lost_deal: 1 });
    const rows = await db.selectFrom("call_extractions").select(["source", "source_id", "company_ids"]).orderBy("source_id").execute();
    assert.deepEqual(rows.map((x) => `${x.source} ${x.source_id} ${(x.company_ids as string[]).join("+")}`), ["deal_cc h1 1", "contact_tool k5 1", "lost_deal l1 2", "note n8 1+2"]);
    const all = await syncCallIntel(db, { maxUsd: 0, sinceDays: null });
    assert.deepEqual([all.fetched.note, all.fetched.lost_deal], [3, 2]); // n1 and n2 (no markers are set here), n8; l1 and l4
  });

  it("champions: buyer-title people with a LinkedIn URL at customers", async () => {
    await seedHubspot(db, {
      companies: [company("1", "cust.com", { lifecyclestage: "customer" }), company("2", "lead.com", { lifecyclestage: "lead" })],
      contacts: [
        { id: "a", companies: ["1"], props: { jobtitle: "VP Marketing", hs_linkedin_url: "https://www.linkedin.com/in/one" } },
        { id: "b", companies: ["1"], props: { jobtitle: "Accountant", hs_linkedin_url: "https://www.linkedin.com/in/two" } },
        { id: "c", companies: ["2"], props: { jobtitle: "VP Marketing", hs_linkedin_url: "https://www.linkedin.com/in/three" } },
      ],
    });
    // Checked just now, so nobody is looked up.
    await db.insertInto("champion_moves").values({ linkedin_url: "https://www.linkedin.com/in/one", status: "same", checked_at: new Date() } as never).execute();
    assert.deepEqual(await checkChampions(db, paidNothing), { contacts: 1, checked: 0, moved: 0, newMoves: 0, inTam: 0, queued: 0, usd: 0 });
  });
});
