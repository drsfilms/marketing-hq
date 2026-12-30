import * as ads from "@app/client/google-ads";
import { sql } from "kysely";
import { getDb } from "../db/index";
import { computeDataLagHours, isDataStale, localDay, shift } from "./dates";
import { json, messageOf, type Run } from "./runs";
import { connectionProblems } from "./settings";
import type { ClientConfig } from "./types";

const current = {
  account: async (id: string) => [await ads.accountInfo(id)],
  campaigns: ads.campaigns, budgets: ads.budgets, adGroups: ads.adGroups, keywords: ads.keywords,
  campaignNegatives: ads.campaignNegatives, sharedNegatives: ads.sharedNegatives, ads: ads.ads, conversionActions: ads.conversionActions,
};
const daily = {
  campaignDays: ads.campaignDays, adGroupDays: ads.adGroupDays, adDays: ads.adDays,
  searchTermDays: ads.searchTermDays, conversionDays: ads.conversionDays,
};
type Current = keyof typeof current;
type Daily = keyof typeof daily;
type Row = Record<string, unknown>;
type StateRow<K extends Current> = Awaited<ReturnType<(typeof current)[K]>>[number];

export async function stateRows<K extends Current>(source: string, report: K): Promise<StateRow<K>[]> {
  const rows = await getDb().selectFrom("google_ads_state").select("data").where("source", "=", source)
    .where("report", "=", report).orderBy("key").execute();
  return rows.map((r) => r.data as StateRow<K>);
}

const watched: Record<Current, string[]> = {
  account: ["status", "currency", "timeZone", "conversionTracking"],
  campaigns: ["name", "status", "budgetId", "biddingStrategyType", "biddingStrategy", "targetCpa", "targetRoas", "targetGoogleSearch", "targetSearchNetwork", "targetContentNetwork", "enableAiMax"],
  budgets: ["amount", "status", "period", "explicitlyShared", "deliveryMethod"],
  adGroups: ["name", "status", "targetCpa", "targetRoas", "cpcBid"],
  keywords: ["text", "matchType", "status", "negative", "cpcBid"],
  campaignNegatives: ["text", "matchType", "status"],
  sharedNegatives: ["sharedSetName", "text", "matchType"],
  ads: ["status", "finalUrls", "headlines", "descriptions"],
  conversionActions: ["name", "status", "primaryForGoal", "includeInConversionsMetric", "countingType"],
};

function stateKey(report: Current, r: Row) {
  if (report === "sharedNegatives") return JSON.stringify([r.campaignId, r.sharedSetId, r.criterionId]);
  const key = ["keywords", "campaignNegatives", "ads"].includes(report) ? r.resourceName : r.id;
  if (!key || key === "undefined") throw new Error("Missing resource ID.");
  return String(key);
}

async function saveCurrent(source: string, report: Current, rows: Row[]) {
  const items = rows.map((data) => ({
    key: stateKey(report, data), data, watched: Object.fromEntries(watched[report].map((k) => [k, data[k]])),
  }));
  await getDb().transaction().execute(async (tx) => {
    const incoming = sql`jsonb_to_recordset(${json(items)}) as i(key text, data jsonb, watched jsonb)`;
    await sql`insert into google_ads_history (source, report, key, before_value, after_value)
      select s.source, s.report, s.key, s.watched, i.watched from google_ads_state s join ${incoming} on i.key = s.key
      where s.source = ${source} and s.report = ${report} and s.watched is distinct from i.watched`.execute(tx);
    await sql`insert into google_ads_state (source, report, key, data, watched)
      select ${source}, ${report}, key, data, watched from ${incoming}
      on conflict (source, report, key) do update set data = excluded.data, watched = excluded.watched
      where google_ads_state.data is distinct from excluded.data`.execute(tx);
    await sql`delete from google_ads_state where source = ${source} and report = ${report}
      and key not in (select key from ${incoming})`.execute(tx);
  });
}

const dimensions: Record<Daily, string[]> = {
  campaignDays: ["campaignId", "adNetworkType"], adGroupDays: ["campaignId", "adGroupId"],
  adDays: ["campaignId", "adGroupId", "adId"],
  searchTermDays: ["campaignId", "adGroupId", "searchTerm", "keyword", "matchType"],
  conversionDays: ["campaignId", "adGroupId", "conversionActionName"],
};

async function savePeriod(source: string, report: Daily, range: ads.Dates) {
  const rows: Row[] = (await daily[report](source, range)).map((row) => ({ ...row }));
  const items = rows.map((data) => {
    const day = String(data.date);
    if (day < range.start || day > range.end || Object.values(data).some((n) => typeof n === "number" && !Number.isFinite(n))) {
      throw new Error("Invalid daily numbers.");
    }
    return { day, key: JSON.stringify(dimensions[report].map((k) => data[k])), data };
  });
  await getDb().transaction().execute(async (tx) => {
    const incoming = sql`jsonb_to_recordset(${json(items)}) as i(day text, key text, data jsonb)`;
    await sql`insert into google_ads_daily (source, report, day, key, data)
      select ${source}, ${report}, day, key, data from ${incoming}
      on conflict (source, report, day, key) do update set data = excluded.data
      where google_ads_daily.data is distinct from excluded.data`.execute(tx);
    await sql`delete from google_ads_daily d where source = ${source} and report = ${report} and day between ${range.start} and ${range.end}
      and not exists (select from ${incoming} where i.day = d.day and i.key = d.key)`.execute(tx);
  });
  return items.length;
}

export function periods(end: string, through: string | null, conversions: boolean) {
  const days = through ? Math.max(conversions ? 30 : 14, (Date.parse(end) - Date.parse(through)) / 86400000) : 90;
  const ranges: ads.Dates[] = [];
  for (let start = shift(end, 1 - days); start <= end; start = shift(start, 30)) {
    ranges.push({ start, end: shift(start, 29) < end ? shift(start, 29) : end });
  }
  return ranges;
}

export async function sync(s: ClientConfig, run: Run) {
  const problems = connectionProblems(s);
  if (problems.length) throw new Error(problems.join(" "));
  const db = getDb(), source = s.google_ads.customer_id;
  const previous = await db.selectFrom("sync_state").selectAll().where("source", "=", source).execute();
  let zone = (await stateRows(source, "account"))[0]?.timeZone;
  const now = new Date();
  for (const report of [...Object.keys(current), ...Object.keys(daily)] as (Current | Daily)[]) {
    const key = { source, report };
    let count = 0;
    try {
      // An interrupted refresh must not leave a partial report marked fresh.
      await db.insertInto("sync_state").values({ ...key, last_error: "Sync incomplete." })
        .onConflict((c) => c.columns(["source", "report"]).doUpdateSet({ last_error: "Sync incomplete." })).execute();
      let newest: string | null = null;
      if (Object.hasOwn(current, report)) {
        const name = report as Current;
        const rows = await current[name](source);
        if (name === "account") {
          const account = rows[0] as StateRow<"account">;
          if (account.id !== source || !account.timeZone || account.manager) throw new Error("Choose an ad account with a time zone.");
          localDay(account.timeZone, now);
          zone = account.timeZone;
        }
        await saveCurrent(source, name, rows.map((row) => ({ ...row })));
        count = rows.length;
      } else {
        if (!zone) throw new Error("Account time zone missing.");
        const end = shift(localDay(zone, now), -1);
        const last = previous.find((r) => r.report === report)?.through_day ?? null;
        const ranges = periods(end, last, report === "conversionDays");
        // The daily reports include conversions too. Refresh the earlier days separately.
        if (ranges[0].start > shift(end, -29)) ranges.unshift({ start: shift(end, -29), end: shift(ranges[0].start, -1) });
        for (const range of ranges) count += await savePeriod(source, report as Daily, range);
        newest = (await db.selectFrom("google_ads_daily").select("day").where("source", "=", source)
          .where("report", "=", report).orderBy("day", "desc").executeTakeFirst())?.day ?? null;
      }
      const through = zone ? shift(localDay(zone, now), -1) : null;
      await db.updateTable("sync_state").set({ last_success: new Date(), last_error: null, through_day: through, newest_day: report in current && zone ? localDay(zone, now) : newest })
        .where("source", "=", source).where("report", "=", report).execute();
      await run.emit(report, `${count} rows`);
    } catch (error) {
      const message = messageOf(error).slice(0, 1000);
      await db.updateTable("sync_state").set({ last_error: message }).where("source", "=", source).where("report", "=", report).execute();
      problems.push(`${report} — ${message}`);
      await run.emit(report, message);
    }
  }
  if (problems.length) throw new Error("Sync failed. " + problems.join("\n"));
  return { report: "Sync complete." };
}

// A quiet campaign is common. A sudden gap after a week with spend needs a check.
async function activity(source: string, through: string, enabled: boolean) {
  const { rows } = await sql<{ name: string; status: string; last: string | null; gap: boolean }>`
    select c.data->>'name' as name, c.data->>'status' as status,
      max(d.day) filter (where (d.data->>'impressions')::float8 > 0) as last,
      count(d.day) filter (where d.day > ${shift(through, -3)}) = 0 and
      count(d.day) filter (where d.day > ${shift(through, -10)} and (d.data->>'cost')::float8 > 0) > 0 as gap
    from google_ads_state c left join google_ads_daily d on d.source = c.source and d.report = 'campaignDays'
      and d.data->>'campaignId' = c.key and d.day between ${shift(through, -89)} and ${through}
    where c.source = ${source} and c.report = 'campaigns'
    group by c.key, c.data->>'name', c.data->>'status'`.execute(getDb());
  const gaps = rows.filter((r) => enabled && r.status === "ENABLED" && r.gap);
  const warnings = rows.filter((r) => r.last !== through).map((r) =>
    `${r.name} · No impressions since ${r.last ? shift(r.last, 1) : shift(through, -89)}${gaps.includes(r) ? ". Three days of rows are missing." : ""}`);
  return { warnings, gap: gaps.length > 0 };
}

export async function freshness(source: string) {
  const [account] = await stateRows(source, "account");
  const states = await getDb().selectFrom("sync_state").selectAll().where("source", "=", source).execute();
  const expected = account && shift(localDay(account.timeZone), -1);
  const through = states.find((r) => r.report === "campaignDays")?.through_day ?? null;
  const { warnings, gap } = through ? await activity(source, through, account?.status === "ENABLED") : { warnings: [], gap: false };
  const reports = [...Object.keys(current), ...Object.keys(daily)].map((report) => {
    const r = states.find((item) => item.report === report);
    const age = computeDataLagHours({ lastSynced: r?.last_success, asOfDate: r?.through_day ?? null, zone: account?.timeZone });
    const stale = !r?.last_success || !!r.last_error || !expected || r.through_day !== expected || isDataStale(age);
    return { ...r, report, age, stale: stale || (report === "campaignDays" && gap) };
  });
  return { account, reports, warnings, stale: reports.some((r) => r.stale), through,
    age: reports.every((r) => r.age != null) ? Math.max(...reports.map((r) => r.age!)) : null };
}
