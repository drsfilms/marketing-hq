import { TEST_COMPANY } from "./setup";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Kysely } from "kysely";
import type { Database } from "../src/db/types";
import { companyDomains, stageFromHubspot, stricterStage, syncCrmLifecycle } from "../src/tam/crm-lifecycle";
import { ownerOptions, parseFilters, searchAccounts } from "../src/tam/query";
import { freshDb } from "./helpers";
import { company, seedHubspot } from "./hubspot-seed";
import { setHubspotConfigForTest } from "../src/tam/hubspot";
import { syncDealCompetitors } from "../src/tam/crm-deals";
import { syncHubspotNames } from "../src/tam/names";

const RIVAL = TEST_COMPANY.competitors![0];

describe("HubSpot lifecycle stages", () => {
  it("maps HubSpot's standard stages and a portal's custom stage ids", () => {
    setHubspotConfigForTest({ lifecycle_stages: { pipeline: ["1002"], prospect: ["1003"], lost: ["1004"] } });
    assert.equal(stageFromHubspot("customer"), "customer");
    assert.equal(stageFromHubspot("opportunity"), "pipeline");
    assert.equal(stageFromHubspot("lead"), "identified");
    assert.equal(stageFromHubspot("1003"), "prospect");
    assert.equal(stageFromHubspot("1002"), "pipeline");
    assert.equal(stageFromHubspot("1004"), "lost");
    assert.equal(stageFromHubspot("999"), "other");
    assert.equal(stageFromHubspot(""), null);
  });
  it("keeps the most off-limits stage when records disagree", () => {
    assert.equal(stricterStage("lost", "customer"), "customer");
    assert.equal(stricterStage("identified", "prospect"), "prospect");
    assert.equal(stricterStage(null, "lost"), "lost");
  });
  it("reads domain, website and additional domains", () => {
    assert.deepEqual(companyDomains({ dom: "Brand.com", web: "https://www.brand.com/shop", extra: "brand.ca;shop.brand.com" }).sort(), ["brand.ca", "brand.com", "shop.brand.com"]);
  });
});

describe("lifecycle filter + sync", () => {
  let db: Kysely<Database>;
  let drop: () => Promise<void>;
  // HubSpot times, N days ago
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const team = (id: string) => ({ id, name: `Team ${id}` });
  const owners = [
    { id: "100", name: "Avery AE", email: "avery@x.com", active: true, teams: [team("111"), team("222")] },
    { id: "200", name: "Jordan Bulk", email: "jordan@x.com", active: true, teams: [team("333")] },
    { id: "300", name: "Gone Rep", email: "gone@x.com", active: false, teams: [team("111")] }, // inactive: never an AE
  ];
  const companies = [
    company("1", "cust.com", { lifecyclestage: "customer", notes_last_contacted: "1970-01-01T00:00:00Z" }),
    company("2", "open.com", { lifecyclestage: "1003", hubspot_owner_id: "300" }),
    company("3", "qual.com", { lifecyclestage: "1002", hubspot_owner_id: "200" }),
    company("4", "lost.com", { lifecyclestage: "1004", hubspot_owner_id: "200", notes_last_contacted: ago(200) }),
    company("5", "lost.com", { hs_additional_domains: "dupe.com", lifecyclestage: "1005", hubspot_owner_id: "100", notes_last_contacted: ago(5) }), // AE + newest contact win
    company("6", "other.com", { hs_additional_domains: "dupe.com", lifecyclestage: "customer" }), // dupe.com: customer wins
    company("7", null, { lifecyclestage: "1001" }), // churned, matched by id only
    company("8", "myshopify.com", { lifecyclestage: "customer" }), // must not leak onto hosted stores
  ];
  const seed = (rows: typeof companies, pad = 1000) =>
    seedHubspot(db, { owners, companies: [...rows, ...Array.from({ length: pad }, (_, i) => company(`p${i}`, null, { lifecyclestage: "1005" }))] });
  const domains = async (q: Record<string, string>) => {
    const p = parseFilters(q);
    assert.ok(p.ok);
    return (await searchAccounts(db, p.filters, 1, 200)).rows.map((r) => r.domain).sort();
  };

  before(async () => {
    ({ db, drop } = await freshDb("crm"));
    // A portal with custom lifecycle stages (numeric option ids) and an AE team, as clients/hubspot.json would set them.
    setHubspotConfigForTest({
      min_companies: 1000,
      lifecycle_stages: { pipeline: ["1002"], prospect: ["1003"], churned: ["1001"], lost: ["1004"], identified: ["1005"] },
    });
    await db.insertInto("app_settings").values({ key: "crm_ae", value: JSON.stringify({ teams: ["111"], include: [], exclude: [] }) } as never).execute();
    for (const d of ["cust.com", "open.com", "qual.com", "lost.com", "dupe.com", "fresh.com", "byid.com", "ca.cust.com", "cust.myshopify.com"]) {
      await db.insertInto("accounts").values({ domain: d, crm_company_id: d === "byid.com" ? "7" : null, hosted_store: d.endsWith(".myshopify.com") }).execute();
    }
    await seed(companies);
    await syncCrmLifecycle(db);
  });
  after(async () => drop());

  it("hides customers, open deals and churned by default", async () => {
    assert.deepEqual(await domains({}), ["cust.myshopify.com", "fresh.com", "lost.com"]);
  });
  it("only-show overrides the hidden list", async () => {
    assert.deepEqual(await domains({ crm_stage: "customer" }), ["ca.cust.com", "cust.com", "dupe.com"]); // subdomain inherits
    assert.deepEqual(await domains({ crm_stage: "prospect,pipeline" }), ["open.com", "qual.com"]);
    assert.deepEqual(await domains({ crm_stage: "not_in_hubspot" }), ["cust.myshopify.com", "fresh.com"]);
  });
  it("unchecking boxes shows those stages; none hides nothing", async () => {
    assert.deepEqual(await domains({ crm_exclude: "none,prospect,pipeline,churned,disqualified,competitor" }), ["ca.cust.com", "cust.com", "cust.myshopify.com", "dupe.com", "fresh.com", "lost.com"]);
    assert.equal((await domains({ crm_exclude: "none" })).length, 9);
  });
  it("refuses to clear stages when almost no company is stored", async () => {
    await seed(companies, 0);
    await assert.rejects(syncCrmLifecycle(db), /refusing/);
    assert.deepEqual(await domains({ crm_stage: "customer" }), ["ca.cust.com", "cust.com", "dupe.com"]);
  });
  it("owner: an active AE wins; inactive and non-AE owners count as not AE", async () => {
    assert.deepEqual(await domains({ owner: "ae", crm_exclude: "none" }), ["dupe.com", "lost.com"]); // dupe.com is an extra domain of company 5
    const notAe = await domains({ owner: "not_ae", crm_exclude: "none" });
    assert.ok(notAe.includes("open.com") && notAe.includes("qual.com") && notAe.includes("fresh.com") && !notAe.includes("lost.com"));
    assert.deepEqual(await domains({ owner: "200", crm_exclude: "none" }), ["qual.com"]);
    const opts = await ownerOptions(db);
    assert.equal(opts[0].owner_id, "100");
    assert.equal(opts[0].is_ae, true);
    assert.equal(opts.find((o) => o.owner_id === "300")?.is_ae, false);
  });
  it("not contacted uses the newest contact on every account, not just site visitors", async () => {
    const r = await domains({ not_contacted_days: "30", crm_exclude: "none" });
    assert.ok(!r.includes("lost.com") && !r.includes("dupe.com") && r.includes("cust.com") && r.includes("fresh.com"));
  });
  it("merged pickers: 12-month visits include the sheet flag; international; SaaS motion", async () => {
    await db.updateTable("accounts").set({ sig_website_visit: true, has_currency_selector: true, has_demo_cta: true }).where("domain", "=", "fresh.com").execute();
    assert.deepEqual(await domains({ visited_within_days: "365" }), ["fresh.com"]);
    assert.deepEqual(await domains({ visited_within_days: "30" }), []); // short windows stay Factors-only
    assert.deepEqual(await domains({ intl: "currency" }), ["fresh.com"]);
    assert.ok(!parseFilters({ intl: "either" }).ok);
    assert.deepEqual(await domains({ saas_motion: "demo" }), ["fresh.com"]);
  });
  it("clears a stage HubSpot no longer has", async () => {
    await seed(companies.filter((c) => c.id !== "2"));
    const r = await syncCrmLifecycle(db);
    assert.equal(r.changed, 1);
    assert.ok((await domains({})).includes("open.com"));
  });

  it("deals: a lost deal sets the win-back state, a later win cancels the tool, and no deals at all refuses to clear", async () => {
    const [comp, other] = ["cust.com", "lost.com"];
    setHubspotConfigForTest({ min_companies: 1, fields: { competitor_used: "property_rival" } }); // the older spelling still works
    const deals = [
      { id: "d1", companies: ["4", "5"], props: { rival: RIVAL.name, hs_is_closed_lost: "true", hs_is_closed_won: "false", hs_v2_date_entered_closedlost: "2026-05-01T10:00:00Z", closedate: "2027-01-01", competitor_renewal_date: "2027-02-03" } },
      { id: "d2", companies: ["1"], props: { rival: RIVAL.name, hs_is_closed_won: "true", hs_v2_date_entered_closedwon: "2026-06-01T10:00:00Z" } },
      { id: "d3", companies: ["1"], props: { rival: null, hs_is_closed_lost: "true" } },
    ];
    await seedHubspot(db, { owners, companies, deals });
    const r = await syncDealCompetitors(db);
    assert.equal(r.deals, 2);
    const row = await db.selectFrom("accounts").select(["crm_lost_to", "crm_lost_at", "crm_competitor_renewal"]).where("domain", "=", other).executeTakeFirstOrThrow();
    assert.equal(row.crm_lost_to, RIVAL.key);
    const obs = await db.selectFrom("observations").innerJoin("accounts", "accounts.id", "observations.account_id").select(["accounts.domain", "field_key"]).where("source_name", "=", "hubspot_deals").where("observations.status", "=", "active").orderBy("accounts.domain").execute();
    assert.ok(obs.some((o) => o.domain === other) && !obs.some((o) => o.domain === comp));
    assert.equal((await syncDealCompetitors(db)).changed, 0);
    await seedHubspot(db, { owners, companies });
    await assert.rejects(syncDealCompetitors(db), /refusing/);
    // deals that name no competitor are a real answer: the state is cleared
    await seedHubspot(db, { owners, companies, deals: [{ id: "d3", companies: ["1"], props: { hs_is_closed_lost: "true" } }] });
    await syncDealCompetitors(db);
    assert.equal((await db.selectFrom("accounts").select("crm_lost_to").where("domain", "=", other).executeTakeFirstOrThrow()).crm_lost_to, null);
  });
  it("names: a HubSpot name replaces a page title on a linked account", async () => {
    await db.updateTable("accounts").set({ name: "Shop, Grills and Outdoor Living" }).where("domain", "=", "byid.com").execute();
    await seedHubspot(db, { companies: [company("7", null, { name: "Byid Grills" })] });
    assert.equal((await syncHubspotNames(db)).renamed, 1);
    assert.equal((await db.selectFrom("accounts").select("name").where("domain", "=", "byid.com").executeTakeFirstOrThrow()).name, "Byid Grills");
    assert.equal((await syncHubspotNames(db)).renamed, 0);
  });
});
