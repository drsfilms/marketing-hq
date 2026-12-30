import { analyticsProperties, analyticsReport, searchAnalytics, searchSites, type SearchDimension } from "@app/client/google";
import { monday } from "../dates";
import type { Day, Field, Group, GroupWeek, Loaded, Source } from "../types";

// Google Analytics 4 and Search Console through the shared client. Only measures that may be added up over days are
// offered: users, rates and average positions are not.

const NONE = "(none)";
const number = (name: string, label: string): Field => ({ name, label, type: "number" });
const text = (name: string, label: string, only?: string[]): Field => ({ name, label, type: "text", ...(only && { only }) });
const date: Field = { name: "date", label: "Date", type: "date" };

const HITS = ["screenPageViews", "eventCount", "keyEvents"];
const GA_FIELDS: Field[] = [
  number("sessions", "Sessions"), number("engagedSessions", "Engaged sessions"), number("newUsers", "New users"), number("screenPageViews", "Page views"),
  number("keyEvents", "Key events"), number("eventCount", "Events"), number("transactions", "Purchases"), number("purchaseRevenue", "Purchase revenue"), number("totalRevenue", "Total revenue"),
  date,
  text("sessionDefaultChannelGroup", "Channel"), text("sessionSourceMedium", "Source and medium"), text("sessionCampaignName", "Campaign"),
  text("landingPage", "Landing page"), text("country", "Country"), text("deviceCategory", "Device"),
  // One session has many pages and events, so sessions by page would count it many times.
  text("pagePath", "Page", HITS), text("eventName", "Event name", ["eventCount", "keyEvents"]),
];
const SC_FIELDS: Field[] = [
  number("clicks", "Clicks"), number("impressions", "Impressions"), date,
  text("query", "Search query"), text("page", "Page"), text("country", "Country"), text("device", "Device"),
];

/** GA4 writes 20260131, Search Console 2026-01-31. */
const day = (value: unknown): string => String(value ?? "").replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
const byDay = (a: Day, b: Day) => a.day.localeCompare(b.day);
const label = (value: unknown): string => String(value ?? "").trim() || NONE;

function weeks(rows: { label: string; day: string; value: number }[]): GroupWeek[] {
  const out = new Map<string, GroupWeek>();
  for (const row of rows) {
    const week = monday(row.day);
    const key = `${week}|${row.label}`;
    const cell = out.get(key) ?? { label: row.label, week, value: 0 };
    cell.value += row.value;
    out.set(key, cell);
  }
  return [...out.values()].sort((a, b) => a.week.localeCompare(b.week) || b.value - a.value);
}

function needsDates(window: unknown): asserts window {
  if (!window) throw new Error("A Google board needs its date.");
}

export const analytics: Source = {
  keep: 30,
  zone: "the property's time zone",
  tables: async () => (await analyticsProperties()).map((p) => ({ id: p.property, name: p.name, about: p.account })),
  fields: async () => ({ countable: false, fields: GA_FIELDS }),
  async load({ table, measure, group }, window): Promise<Loaded> {
    needsDates(window);
    const { start, end } = window;
    const [days, top] = await Promise.all([
      analyticsReport(table, { start: window.from, end, dimensions: ["date"], metrics: [measure] }),
      group ? analyticsReport(table, { start, end, dimensions: [group], metrics: [measure], orderBy: measure, limit: 8 }) : [],
    ]);
    const names = top.slice(0, 6).map((row) => String(row[group!] ?? "")).filter(Boolean);
    const cells = names.length ? await analyticsReport(table, {
      start, end, dimensions: ["date", group!], metrics: [measure], limit: 3000,
      filter: { filter: { fieldName: group, inListFilter: { values: names, caseSensitive: true } } },
    }) : [];
    return {
      daily: days.map((row) => ({ day: day(row.date), value: row[measure] })).sort(byDay),
      groups: top.map((row) => ({ label: label(row[group!]), value: row[measure] })),
      matrix: weeks(cells.map((row) => ({ label: label(row[group!]), day: day(row.date), value: row[measure] }))),
      total: null, latest: null,
    };
  },
};

export const search: Source = {
  keep: 30,
  lag: 3, // Google holds back the newest two or three days
  zone: "Pacific time",
  tables: async () => (await searchSites()).sort().map((site) => ({ id: site, name: site.replace(/^sc-domain:/, ""), about: site.startsWith("sc-domain:") ? "whole domain" : "address" })),
  fields: async () => ({ countable: false, fields: SC_FIELDS }),
  async load({ table, measure, group }, window): Promise<Loaded> {
    needsDates(window);
    const { start, end } = window;
    const by = group as SearchDimension | null;
    const value = (row: { clicks: number; impressions: number }) => (measure === "impressions" ? row.impressions : row.clicks);
    const [days, rows] = await Promise.all([
      searchAnalytics(table, { start: window.from, end, dimensions: ["date"] }),
      by ? searchAnalytics(table, { start, end, dimensions: [by] }) : [], // sorted by clicks, whatever the measure is
    ]);
    const top = rows.map((row) => ({ name: String(row[by as "query"] ?? ""), value: value(row) })).sort((a, b) => b.value - a.value).slice(0, 8);
    const cells = await Promise.all(top.slice(0, 6).filter((row) => row.name).map(async ({ name }) => (
      await searchAnalytics(table, { start, end, dimensions: ["date"], filters: [{ dimension: by!, operator: "equals", expression: name }] })
    ).map((row) => ({ label: label(name), day: day(row.date), value: value(row) }))));
    return {
      daily: days.map((row) => ({ day: day(row.date), value: value(row) })).sort(byDay),
      groups: top.map((row): Group => ({ label: label(row.name), value: row.value })),
      matrix: weeks(cells.flat()),
      total: null, latest: null,
    };
  },
};
