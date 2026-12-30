import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listSearchTerms } from "./search-terms";
import { sampleClient } from "./test/fixtures";
import { withReportsQuery } from "./reports";

describe("listSearchTerms", () => {
  it("puts conversion and minSpend filters in HAVING, not WHERE", async () => {
    const sql: string[] = [];
    await withReportsQuery(async (query,params) => {
      if (query.includes("search_term AS term")) assert.deepEqual(params, ["2026-05-13",30,"1",25,50]);
      sql.push(query);
      if (query.includes("max(date)::text")) {
        return { columns: [], results: [{ max_d: "2026-05-13" }] };
      }
      return { columns: [], results: [] };
    }, () =>
      listSearchTerms(sampleClient(), {
        campaign: "testing",
        lookbackDays: 30,
        sort: "conversions",
        conversions: "zero",
        minSpend: 25,
      }),
    );

    const hunt = sql.find((query) => query.includes("search_term AS term"));
    assert.ok(hunt);
    assert.match(hunt, /HAVING sum\(conversions\) = 0 AND sum\(cost_micros\)\/1e6 >= \$4/);
    assert.match(hunt, /campaign_id = \$3/);
  });

  it("binds a dashed campaign id as digits", async () => {
    const sql: string[] = [];
    await withReportsQuery(async (query,params) => {
      if (query.includes("search_term AS term")) assert.deepEqual(params, ["2026-05-13",7,"1234567890",50]);
      sql.push(query);
      if (query.includes("max(date)::text")) {
        return { columns: [], results: [{ max_d: "2026-05-13" }] };
      }
      return { columns: [], results: [] };
    }, () =>
      listSearchTerms(
        sampleClient({
          campaigns: {
            testing_campaign_id: "123-456-7890",
            testing_campaign_name: "testing",
            winners_campaign_id: "2",
            winners_campaign_name: "winners",
            brand_protection_campaign_id: "3",
            brand_protection_campaign_name: "brand",
          },
        }),
        {
          campaign: "testing",
          lookbackDays: 7,
          sort: "spend",
        },
      ),
    );

    const hunt = sql.find((query) => query.includes("search_term AS term"));
    assert.ok(hunt);
    assert.match(hunt, /campaign_id = \$3/);
  });
});
