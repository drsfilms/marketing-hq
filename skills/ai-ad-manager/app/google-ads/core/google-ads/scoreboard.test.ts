import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  getReportsLagHours,
  resetCampaignStatsSyncedProbe,
} from "./scoreboard";
import { sampleClient } from "./test/fixtures";
import { withReportsQuery } from "./reports";

describe("loadCampaignStatsAsOf probe", () => {
  afterEach(() => {
    resetCampaignStatsSyncedProbe();
  });

  it("does not re-probe last_success after an unknown-column miss", async () => {
    const sqls: string[] = [];
    await withReportsQuery(
      async (sql) => {
        sqls.push(sql);
        if (sql.includes("last_success")) {
          throw new Error(
            "Unknown expression identifier `last_success`",
          );
        }
        return {
          columns: ["max_d"],
          results: [{ max_d: "2026-09-17" }],
        };
      },
      async () => {
        await getReportsLagHours(sampleClient());
        await getReportsLagHours(sampleClient());
      },
    );

    assert.equal(
      sqls.filter((sql) => sql.includes("last_success")).length,
      1,
    );
    assert.equal(sqls.filter((sql) => !sql.includes("last_success")).length, 2);
  });
});
