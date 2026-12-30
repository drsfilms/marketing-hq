import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { cachedReportsLagHours, type AgentRunContext } from "./context";
import { resetCampaignStatsSyncedProbe } from "./scoreboard";
import { sampleClient } from "./test/fixtures";
import { withReportsQuery } from "./reports";

function runContext(input?: {
  reportsLagHours?: number | null;
  reportsLagChecked?: boolean;
}): AgentRunContext {
  return {
    client: sampleClient(),
    runId: "run-1",
    dryRun: true,
    ads: null,
    writesUsed: 0,
    health: null,
    reportsLagHours: input?.reportsLagHours,
    reportsLagChecked: input?.reportsLagChecked,
  };
}

describe("cachedReportsLagHours", () => {
  afterEach(() => {
    resetCampaignStatsSyncedProbe();
  });

  it("does not treat an unchecked null as a known miss", async () => {
    const ctx = runContext({ reportsLagHours: null });
    let calls = 0;
    const lag = await withReportsQuery(
      async () => {
        calls += 1;
        return {
          columns: ["max_d", "last_synced"],
          results: [
            { max_d: "2026-09-18", last_synced: "2026-09-18 20:00:00" },
          ],
        };
      },
      () => cachedReportsLagHours(ctx),
    );

    assert.equal(calls, 1);
    assert.equal(typeof lag, "number");
    assert.equal(ctx.reportsLagChecked, true);
  });

  it("records a failed lag read so later writes do not re-query", async () => {
    const ctx = runContext();
    let calls = 0;
    const lag = await withReportsQuery(
      async () => {
        calls += 1;
        throw new Error("reports unavailable");
      },
      async () => {
        const first = await cachedReportsLagHours(ctx);
        const second = await cachedReportsLagHours(ctx);
        return { first, second };
      },
    );

    assert.equal(lag.first, null);
    assert.equal(lag.second, null);
    assert.equal(calls, 1);
    assert.equal(ctx.reportsLagChecked, true);
  });

  it("reuses a finite cached lag without asking again", async () => {
    const ctx = runContext({
      reportsLagHours: 3.5,
      reportsLagChecked: true,
    });
    let calls = 0;
    const lag = await withReportsQuery(
      async () => {
        calls += 1;
        return { columns: [], results: [] };
      },
      () => cachedReportsLagHours(ctx),
    );

    assert.equal(lag, 3.5);
    assert.equal(calls, 0);
    assert.equal(ctx.reportsLagChecked, true);
  });
});
