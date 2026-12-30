import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  asDateString,
  computeReportsLagHours,
  isReportsStale,
  parseReportsTimestamp,
} from "./dates";

describe("parseReportsTimestamp", () => {
  it("reads A timestamp without a zone strings as UTC", () => {
    const parsed = parseReportsTimestamp("2026-09-17 23:46:05.667000");
    assert.ok(parsed);
    assert.equal(parsed.toISOString(), "2026-09-17T23:46:05.667Z");
  });

  it("keeps an explicit offset instead of appending Z", () => {
    const parsed = parseReportsTimestamp("2026-09-17 23:46:05+00:00");
    assert.ok(parsed);
    assert.equal(parsed.toISOString(), "2026-09-17T23:46:05.000Z");
  });
});

describe("computeReportsLagHours", () => {
  const nowMs = Date.parse("2026-09-18T00:31:00.000Z");

  it("uses last report sync when present and data is current", () => {
    const hours = computeReportsLagHours({
      asOfDate: "2026-09-17",
      lastSynced: "2026-09-17 23:46:05.667000",
      nowMs,
    });
    assert.ok(hours != null);
    assert.ok(hours > 0.7 && hours < 0.8);
  });

  it("keeps a sync fresh across account midnight for 12 hours", () => {
    const lag = computeReportsLagHours({
      asOfDate:"2026-09-18",
      dayEnd:"2026-09-18T07:00:00Z",
      lastSynced:"2026-09-19T06:30:00Z",
      nowMs:Date.parse("2026-09-19T18:00:00Z"),
    });
    assert.equal(lag,11.5);
    assert.equal(isReportsStale(lag),false);
  });

  it("allows the full 25-hour account day when clocks go back", () => {
    const lag = computeReportsLagHours({
      asOfDate:"2026-11-01",
      dayEnd:"2026-11-01T07:00:00Z",
      graceEnd:"2026-11-02T08:00:00Z",
      lastSynced:"2026-11-02T07:45:00Z",
      nowMs:Date.parse("2026-11-02T19:30:00Z"),
    });
    assert.equal(lag,11.75);
    assert.equal(isReportsStale(lag),false);
  });

  it("does not treat today's max(date) as 24h stale after UTC midnight", () => {
    const hours = computeReportsLagHours({
      asOfDate: "2026-09-17",
      nowMs,
    });
    assert.ok(hours != null);
    assert.ok(hours < 1, `expected <1h from end of asOf day, got ${hours}`);
  });

  it("uses the ad account midnight when checking an old stats day", () => {
    const hours = computeReportsLagHours({
      asOfDate: "2026-09-15",
      dayEnd: "2026-09-16T04:00:00Z",
      nowMs: Date.parse("2026-09-17T16:00:00Z"),
    });
    assert.equal(hours, 12);
  });

  it("reports multi-day lag when max(date) is actually old", () => {
    const hours = computeReportsLagHours({
      asOfDate: "2026-09-15",
      nowMs,
    });
    assert.ok(hours != null);
    // 48h from end-of-day minus the one-day Ads reporting slack.
    assert.ok(hours > 24 && hours < 25);
  });

  it("does not refuse a morning run on yesterday's max(date) without a sync time", () => {
    const hours = computeReportsLagHours({
      asOfDate: "2026-09-17",
      nowMs: Date.parse("2026-09-18T12:00:00.000Z"),
    });
    assert.ok(hours != null);
    assert.equal(isReportsStale(hours), false);
  });

  it("does not let a fresh sync hide a stale max(date)", () => {
    const hours = computeReportsLagHours({
      asOfDate: "2026-09-15",
      lastSynced: "2026-09-17 23:46:05.667000",
      nowMs,
    });
    assert.ok(hours != null);
    assert.ok(hours > 24, `expected data-age to dominate, got ${hours}`);
    assert.ok(isReportsStale(hours));
  });

  it("returns 0 when asOf is still the current UTC day and there is no sync time", () => {
    const hours = computeReportsLagHours({
      asOfDate: "2026-09-18",
      nowMs,
    });
    assert.equal(hours, 0);
  });
});

describe("asDateString", () => {
  it("keeps a YYYY-MM-DD prefix", () => {
    assert.equal(asDateString("2026-09-17 00:00:00"), "2026-09-17");
  });
});

describe("isReportsStale", () => {
  it("treats null lag as not stale", () => {
    assert.equal(isReportsStale(null), false);
    assert.equal(isReportsStale(12), false);
    assert.equal(isReportsStale(12.1), true);
  });
});
