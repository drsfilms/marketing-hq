import "./setup";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Kysely } from "kysely";
import type { Database } from "../src/db/types";
import { integrationDemand, readShipped, syncIntegrationGaps, writeShipped } from "../src/tam/integration-gaps";
import { ALL_PLAYS, PLAY_BY_SLUG } from "../src/tam/plays";
import { countAccounts, getAccountDetail, parseFilters, searchAccounts } from "../src/tam/query";
import { WHY_NOW_WEIGHTS, whyNow } from "../src/tam/why-now";
import { PLAYS } from "../src/tam/plays";
import { freshDb } from "./helpers";
import { company, seedHubspot } from "./hubspot-seed";

describe("integration gaps: sync, filters, shipped registry", () => {
  let db: Kysely<Database>;
  let drop: () => Promise<void>;
  const companies = [company("c1", "alpha.com"), company("c2", "beta.com"), company("c3", null), company("c4", "delta.com")];
  const lost = { hs_is_closed_won: "false", hs_is_closed_lost: "true" };
  const deals = [
    { id: "1", companies: ["c1"], props: { ...lost, missing_integration: "Google Ads", hs_v2_date_entered_closedlost: "2026-05-01T10:00:00Z", createdate: "2026-04-01T10:00:00Z" } },
    { id: "2", companies: ["c2"], props: { ...lost, missing_integration: "none", createdate: "2026-04-01T10:00:00Z" } },
    { id: "3", companies: ["c3"], props: { ...lost, missing_integration: "Klaviyo", hs_v2_date_entered_closedlost: "2026-06-01T10:00:00Z" } }, // matched by company id
    { id: "4", companies: ["c4"], props: { missing_integration: "Salesforce", hs_is_closed_won: "true", hs_is_closed_lost: "false", closedate: "2026-03-01T00:00:00Z" } }, // won: ignored
    { id: "5", companies: ["c1"], props: { ...lost, missing_integration: null } },
  ];

  before(async () => {
    ({ db, drop } = await freshDb("gaps"));
    await db.insertInto("accounts").values([
      { domain: "alpha.com" }, { domain: "beta.com" }, { domain: "gamma.com", crm_company_id: "c3" }, { domain: "delta.com" },
      { domain: "eps.com", lost_reason: "integration_missing", lost_reason_detail: "Needs a Google Ads integration; they pull reports by hand today", lost_reason_at: "2026-02-01" },
      { domain: "zeta.com", lost_reason: "price", lost_reason_detail: "Too expensive, they use Salesforce" } as never, // wrong reason: ignored
      { domain: "stale.com", integration_gaps: ["marketo"] } as never, // no source any more: cleared
    ]).execute();
  });
  after(async () => drop());

  const gaps = async () => Object.fromEntries((await db.selectFrom("accounts").select(["domain", "integration_gaps"]).execute()).map((r) => [r.domain, [...r.integration_gaps].sort()]));

  it("fills gaps from the deal field and from lost reasons, ignoring junk and won deals", async () => {
    await seedHubspot(db, { companies, deals });
    const r = await syncIntegrationGaps(db);
    assert.deepEqual(await gaps(), { "alpha.com": ["google_ads"], "beta.com": [], "gamma.com": ["klaviyo"], "delta.com": [], "eps.com": ["google_ads"], "zeta.com": [], "stale.com": [] });
    assert.equal(r.accountsWithGap, 3);
    const a = await db.selectFrom("accounts").select("integration_gap_at").where("domain", "=", "alpha.com").executeTakeFirstOrThrow();
    assert.equal(new Date(a.integration_gap_at!).toISOString().slice(0, 10), "2026-05-01");
  });

  it("is idempotent and refuses to clear everything when no deal is stored", async () => {
    assert.equal((await syncIntegrationGaps(db)).changed, 0);
    await seedHubspot(db, { companies });
    await assert.rejects(() => syncIntegrationGaps(db), /refusing/);
    assert.equal((await gaps())["alpha.com"][0], "google_ads");
  });

  const domains = async (q: Record<string, string>) => {
    const p = parseFilters({ crm_exclude: "none", ...q });
    assert.ok(p.ok, JSON.stringify(p));
    return (await searchAccounts(db, p.filters, 1, 200)).rows.map((r) => r.domain).sort();
  };

  it("filters by slug, any, and shipped", async () => {
    assert.deepEqual(await domains({ integration_gap: "google_ads" }), ["alpha.com", "eps.com"]);
    assert.deepEqual(await domains({ integration_gap: "klaviyo,marketo" }), ["gamma.com"]);
    assert.deepEqual(await domains({ integration_gap: "any" }), ["alpha.com", "eps.com", "gamma.com"]);
    assert.deepEqual(await domains({ integration_shipped: "1" }), []); // 1|0 and true|false both work
    assert.deepEqual(await domains({ integration_shipped: "true" }), []);
    assert.ok(!parseFilters({ integration_gap: "Bad Slug!" }).ok);
  });

  it("shipping an integration lights up its accounts, tags them and raises their rank", async () => {
    await writeShipped(db, [{ slug: "google_ads", shipped_at: "2026-10-15", note: "GA" }]);
    assert.deepEqual((await readShipped(db)).map((e) => e.slug), ["google_ads"]);
    assert.deepEqual(await domains({ integration_shipped: "1" }), ["alpha.com", "eps.com"]);
    assert.deepEqual(await domains({ integration_shipped: "false" }), ["beta.com", "delta.com", "gamma.com", "stale.com", "zeta.com"]);
    const p = parseFilters({ crm_exclude: "none", integration_shipped: "true", sort: "why_now" });
    assert.ok(p.ok);
    const { rows } = await searchAccounts(db, p.filters, 1, 10);
    const tags = whyNow(rows[0] as never, Date.parse("2026-11-12T12:00:00Z"));
    assert.equal(tags[0].key, "integration_shipped");
    assert.equal(tags[0].label, "Asked for Google Ads, shipped Oct 2026");
    assert.equal(tags[0].at?.toISOString().slice(0, 10), "2026-10-15");
    // the tag's weight is also in the why_now sort: a shipped account outranks an unshipped one with a gap
    const all = parseFilters({ crm_exclude: "none", integration_gap: "any", sort: "why_now" });
    assert.ok(all.ok);
    assert.equal((await searchAccounts(db, all.filters, 1, 10)).rows.at(-1)!.domain, "gamma.com");
    assert.equal(await countAccounts(db, p.filters), 2);
    const detail = await getAccountDetail(db, (await db.selectFrom("accounts").select("id").where("domain", "=", "alpha.com").executeTakeFirstOrThrow()).id);
    assert.equal((detail!.account as { integration_shipped: unknown[] }).integration_shipped.length, 1);
  });

  it("demand counts accounts that asked and those lost over it", async () => {
    const d = await integrationDemand(db);
    const gads = d.find((x) => x.slug === "google_ads")!;
    assert.deepEqual([gads.asked, gads.lost, gads.shipped_at], [2, 1, "2026-10-15"]);
    assert.equal(d.find((x) => x.slug === "klaviyo")!.shipped_at, null);
  });

  it("the play exists, sits in the talked stage, and the weight is a stated-renewal weight", () => {
    const play = PLAY_BY_SLUG.get("integration-shipped")!;
    assert.equal(play.stage, "talked");
    assert.deepEqual(play.filters.integration_shipped, true);
    assert.equal(ALL_PLAYS.length, new Set(ALL_PLAYS.map((p) => p.slug)).size);
    assert.ok(PLAYS.includes(play));
    assert.equal(WHY_NOW_WEIGHTS.integration_shipped, WHY_NOW_WEIGHTS.renewal);
  });
});
