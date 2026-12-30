"use strict";

const { pool, ownedTransaction, exclusive } = require("./database");
const config = require("./config_store");
const wordKey = require("./words");
const { google, meta } = require("./platforms");
const hubspot = require("./hubspot_source");

const inventory = require("./google_assets");
const state = { meta: ["campaigns","adSets","ads"], google: ["campaigns","adGroups","ads","keywords",
  "budgets","campaignNegatives","sharedNegatives","conversionActions","assetLinks","videoAds"] };
const daily = {
  meta: { campaignDays: ["campaign_id"], adDays: ["ad_id"] },
  google: {
    assetGroupDays: ["campaignId","assetGroupId"],
    impressionShareDays: ["campaignId"], campaignDays: ["campaignId","adNetworkType"], adGroupDays: ["campaignId","adGroupId"],
    adDays: ["campaignId","adGroupId","adId"], searchTermDays: ["campaignId","adGroupId","searchTerm","keyword","matchType"],
    landingPageDays: ["campaignId","unexpandedFinalUrl"], conversionDays: ["adGroupId","conversionActionName"],
    keywordDays: ["campaignId","adGroupId","criterionId"],
    keywordConversions: ["campaignId","adGroupId","criterionId","conversionActionName"],
    termConversions: ["campaignId","adGroupId","searchTerm","conversionActionName"],
    adConversions: ["campaignId","adGroupId","adId","conversionActionName"],
  },
};
const reports = { hubspot: ["deals","contacts"] };
for (const s of Object.keys(state)) reports[s] = [...state[s], ...Object.keys(daily[s])];
// Search jobs do not need video or asset group reports.
const required = source => source === "google"
  ? reports.google.filter(name => !["assetLinks","videoAds","assetGroupDays"].includes(name)) : reports[source];
const calendars = new Map();
function today(zone, date = new Date()) {
  if (!calendars.has(zone)) calendars.set(zone,new Intl.DateTimeFormat("en-CA",{ timeZone:zone }));
  return calendars.get(zone).format(new Date(date));
}
const shift = (d,n) => new Date(Date.parse(d) + n*86400000).toISOString().slice(0,10);
const fixed = "1970-01-01";

function keyFor(report, row, fields) {
  if (fields) {
    if (!row[fields[0]]) throw new Error("Missing report id");
    return JSON.stringify(fields.map(f => row[f] ?? null));
  }
  const id = row.id || row.criterionId || row.sharedSetId;
  if (!id || id === "undefined") throw new Error("Missing object id");
  return JSON.stringify([row.campaignId,row.adGroupId,row.sharedSetId,row.criterionId,id]);
}

// Compare settings, not sync times or performance.
const watched = ["status","name","effective_status","daily_budget","lifetime_budget","targetCpa","targetRoas",
  "budgetAmount","amount","biddingStrategyType","cpcBidCeiling","targetContentNetwork","targetSearchNetwork",
  "targetPartnerSearchNetwork","positiveGeoTargetType","enableAiMax","text","matchType","negative","cpcBid",
  "approvalStatus","creative","finalUrls","headlines","descriptions","optimization_goal","billing_event"];
const settings = data => data ? JSON.stringify(watched.map(k => k==="creative" ? data.creative?.id : data[k] ?? null)) : null;

async function replace(source,account,report,start,end,rows,kind) {
  const ids = [source,account,report];
  const entries = new Map();
  for (const data of rows) {
    const day = kind === "daily" ? data.date : fixed;
    if (!day || day < start || day > end) throw new Error("Day outside report period");
    const key = keyFor(report,data,daily[source]?.[report]);
    const saved = report==="searchTermDays" ? {...data,searchWords:wordKey(data.searchTerm)} : data;
    entries.set(day + key, { day,key,data:saved });
  }
  await ownedTransaction(async db => {
    const args = [...ids,start,end,JSON.stringify([...entries.values()])];
    const input = "jsonb_to_recordset($6::jsonb) AS i(day date,key text,data jsonb)";
    if (kind === "state") {
      const old = (await db.query("SELECT key,data FROM report_rows WHERE source=$1 AND account=$2 AND report=$3",ids)).rows;
      const before = new Map(old.map(r => [r.key,r.data]));
      const initialized = (await db.query("SELECT 1 FROM sync_state WHERE source=$1 AND account=$2 AND report=$3 AND last_success IS NOT NULL",ids)).rows.length;
      if (initialized) {
        for (const key of new Set([...before.keys(), ...Array.from(entries.values(),r => r.key)])) {
          const prev = before.get(key), next = entries.get(fixed + key)?.data;
          if (settings(prev) !== settings(next)) await db.query(`INSERT INTO setting_changes(source,account,report,key,previous,current_value)
            VALUES($1,$2,$3,$4,$5,$6)`,[...ids,key,JSON.stringify(prev ?? null),JSON.stringify(next ?? null)]);
        }
      }
    }
    if (kind !== "delta") await db.query(`WITH incoming AS MATERIALIZED (SELECT day,key FROM ${input})
      DELETE FROM report_rows r WHERE source=$1 AND account=$2 AND report=$3
      AND (r.source<>'meta' OR r.report NOT IN ('campaignDays','adDays') OR EXISTS (
        SELECT FROM report_rows live WHERE live.source=r.source AND live.account=r.account
        AND live.report=CASE r.report WHEN 'campaignDays' THEN 'campaigns' ELSE 'ads' END
        AND live.data->>'id'=coalesce(r.data->>'ad_id',r.data->>'campaign_id')
        AND coalesce(live.data->>'effective_status',live.data->>'status','') NOT IN ('ARCHIVED','DELETED','ADSET_ARCHIVED','CAMPAIGN_ARCHIVED')
        AND (r.report='campaignDays' OR r.data->>'campaign_id' IS NULL OR EXISTS (
          SELECT FROM report_rows c WHERE c.source=r.source AND c.account=r.account AND c.report='campaigns'
            AND c.data->>'id'=r.data->>'campaign_id' AND coalesce(c.data->>'effective_status',c.data->>'status','') NOT IN ('ARCHIVED','DELETED')))
        AND (r.data->>'adset_id' IS NULL OR EXISTS (SELECT FROM report_rows sets
          WHERE sets.source=r.source AND sets.account=r.account AND sets.report='adSets'
            AND sets.data->>'id'=r.data->>'adset_id' AND coalesce(sets.data->>'effective_status',sets.data->>'status','') NOT IN ('ARCHIVED','DELETED','CAMPAIGN_ARCHIVED')))
      ))
      AND day BETWEEN $4 AND $5 AND NOT EXISTS (SELECT FROM incoming i WHERE i.day=r.day AND i.key=r.key)`,args);
    await db.query(`INSERT INTO report_rows SELECT $1,$2,$3,i.day,i.key,i.data FROM ${input}
      WHERE i.day BETWEEN $4 AND $5 ON CONFLICT(source,account,report,day,key)
      DO UPDATE SET data=excluded.data WHERE report_rows.data IS DISTINCT FROM excluded.data`,args);
  });
}

async function keywordMetrics(customer,report,{start,end}) {
  const byAction = report === "keywordConversions";
  const fields = byAction ? "segments.conversion_action_name, metrics.all_conversions" :
    "metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions";
  const data = await google.search(customer,`SELECT campaign.id,ad_group.id,ad_group_criterion.criterion_id,segments.date,${fields}
    FROM keyword_view WHERE segments.date BETWEEN '${start}' AND '${end}'${byAction ? " AND metrics.all_conversions > 0" : ""}`);
  return data.map(r=>({date:r.segments.date,campaignId:r.campaign.id,adGroupId:r.adGroup.id,
    criterionId:r.adGroupCriterion.criterionId,conversionActionName:r.segments.conversionActionName,
    ...r.metrics,cost:Number(r.metrics?.costMicros||0)/1e6}));
}

async function conversions(customer, report, {start,end}) {
  const term = report === "termConversions";
  const rows = await google.search(customer, `SELECT campaign.id, ad_group.id,
    ${term ? "search_term_view.search_term" : "ad_group_ad.ad.id"}, segments.date,
    segments.conversion_action_name, metrics.all_conversions FROM ${term ? "search_term_view" : "ad_group_ad"}
    WHERE segments.date BETWEEN '${start}' AND '${end}' AND metrics.all_conversions > 0`);
  return rows.map(r => ({ date:r.segments.date, campaignId:r.campaign.id, adGroupId:r.adGroup.id,
    searchTerm:r.searchTermView?.searchTerm, adId:r.adGroupAd?.ad.id, conversionActionName:r.segments.conversionActionName,
    allConversions:Number(r.metrics.allConversions) }));
}

async function crm(account,report,last,started) {
  const properties = hubspot.properties(report);
  const signature = JSON.stringify(properties);
  const full = !last?.last_success || !last.last_full || last.properties !== signature ||
    today("UTC",last.last_full) !== today("UTC",started);
  // A search can miss recent edits. Only a complete listing proves a deletion.
  const since = full ? undefined : new Date(+new Date(last.last_success) - 15*60*1000);
  const rows = await hubspot[report]({ since, properties });
  const records = rows.filter(r => !r.archived).map(r => ({
    id:r.id, properties:Object.fromEntries(properties.map(k => [k,r.properties[k] ?? null])),
    ...(report === "deals" && {won:r.won,lost:r.lost,links:r.links}),
  }));
  await replace("hubspot",account,report,fixed,fixed,records,full ? "full" : "delta");
  const available=report==="deals" ? (await hubspot.fields(report)).map(f=>f.name) : [];
  return {full,signature,available};
}

// Clamp to the last day of the target month, including leap years.
function metaLimit(end) {
  const [year,month,day] = end.split("-").map(Number);
  const last = new Date(Date.UTC(year,month-37,0)).getUTCDate();
  return new Date(Date.UTC(year,month-38,Math.min(day,last))).toISOString().slice(0,10);
}

function metaStart(end) {
  const launch = config.get("sources").meta.launch_date || shift(end,-89);
  if (launch > end) throw new Error("Meta launch date is in the future");
  return launch < metaLimit(end) ? metaLimit(end) : launch;
}

// The first covered day includes days with zero delivery.
function periods(source, report, end, last) {
  const start = source==="meta" ? metaStart(end) : shift(end,-89);
  if (!last?.last_success || !last.first_day || !last.complete_day) return [[start,end]];
  const first = last.first_day;
  const recent = shift(end, report==="impressionShareDays" ? -13 : -29);
  const resume = shift(last.complete_day,1);
  const refresh = resume < recent ? resume : recent;
  const limit = source==="meta" ? metaLimit(end) : fixed;
  if (resume < limit) return [[limit,end]];
  const from = [limit,first,refresh].sort().at(-1);
  const ranges = [];
  if (start < first) ranges.push([start,shift(first,-1)]);
  ranges.push([from,end]);
  return ranges;
}

async function metaDays(account,level,range,backfill) {
  const rows=await meta.insights(account,{...range,level});
  if (!backfill) return rows;
  const archived=await meta.all(account+"/insights",{
    level,time_increment:1,time_range:{since:range.start,until:range.end},limit:500,
    fields:"campaign_id,campaign_name,"+(level==="ad"?"adset_id,ad_id,ad_name,":"")+"date_start,spend,impressions,reach,inline_link_clicks,actions",
    filtering:[{field:level+".effective_status",operator:"IN",value:["ARCHIVED"]}],
  });
  // replace() deduplicates on id and day. Prefer the ordinary response.
  return [...archived.map(r=>({...r,date:r.date_start,actions:Object.fromEntries(
    (r.actions||[]).map(a=>[a.action_type,Number(a.value)]))})),...rows];
}

async function pull(source,account,report,end,last) {
  const api = source === "meta" ? meta : Object.hasOwn(inventory,report) ? inventory : google;
  if (state[source].includes(report)) return replace(source,account,report,fixed,fixed,await api[report](account),"state");
  const ranges = periods(source,report,end,last);
  for (const [from,until] of ranges) {
    for (let start=from; start<=until; start=shift(start,14)) {
      const range = { start, end: shift(start,13) < until ? shift(start,13) : until };
      const rows = report.startsWith("keyword") ? await keywordMetrics(account,report,range)
        : source === "meta" ? await metaDays(account,report==="adDays"?"ad":"campaign",range,!last?.first_day || start<last.first_day)
        : report.endsWith("Conversions") ? await conversions(account,report,range) : await api[report](account,range);
      await replace(source,account,report,start,range.end,rows,"daily");
    }
  }
  const start = ranges[0][0];
  const continuous = last?.last_success && last.complete_day && shift(last.complete_day,1) >= start;
  return continuous && last.first_day && last.first_day < start ? last.first_day : start;
}

const record = (sql,args) => ownedTransaction(db => db.query(sql,args));

async function syncSource(source,mode) {
  if (!Object.hasOwn(reports,source)) throw new Error("Unknown source");
  await config.refresh(true);
  const errors = [];
  let account = config.account(source), zone = "UTC", currency=null;
  try {
    if (source === "hubspot") {
      account = "default";
      if (!hubspot.connected()) throw new Error("HubSpot is not connected");
    } else if (source === "meta") {
      account = meta.account(account);
      const info=await meta.accountInfo(account);
      zone=info.timezone_name; currency=info.currency;
    } else {
      account = google.customer(account);
      const info=await google.accountInfo(account);
      zone=info.timeZone; currency=info.currencyCode || info.currency;
    }
    if (!zone || !account) throw new Error("Missing account or time zone");
    today(zone);
    await record(`INSERT INTO ad_accounts(source,account,zone,currency) VALUES($1,$2,$3,$4) ON CONFLICT(source)
      DO UPDATE SET zone=excluded.zone,account=excluded.account,currency=excluded.currency`,[source,account,zone,currency||null]);
    await config.refresh(true);
  } catch (e) {
    if (e.code === "LEASE_LOST") throw e;
    if (account) {
      await record(`INSERT INTO sync_state(source,account,report,last_error)
        SELECT $1,$2,report,'Account check failed' FROM unnest($3::text[]) AS names(report)
        ON CONFLICT(source,account,report) DO UPDATE SET last_error=excluded.last_error`,[source,account,reports[source]]);
    }
    return [source + " account check failed"];
  }
  const end = today(zone);
  const selected = mode === "ads" ? ["ads"] : mode === "job" ? required(source) : reports[source];
  for (const report of selected) {
    const ids = [source,account,report];
    const last = (await pool.query("SELECT last_success,last_full,properties,first_day::text,complete_day::text FROM sync_state WHERE source=$1 AND account=$2 AND report=$3",ids)).rows[0];
    try {
      // A crash between periods must leave the report unsafe for writes.
      await record("UPDATE sync_state SET last_error='Sync incomplete' WHERE source=$1 AND account=$2 AND report=$3",ids);
      const started = new Date();
      let snapshot, firstDay;
      if (source === "hubspot") snapshot = await crm(account,report,last,started);
      else firstDay = await pull(source,account,report,end,last);
      const newest = snapshot || state[source]?.includes(report) ? end :
        (await pool.query("SELECT max(day)::text newest FROM report_rows WHERE source=$1 AND account=$2 AND report=$3",ids)).rows[0].newest;
      await record(`INSERT INTO sync_state(source,account,report,last_success,newest_day,complete_day,last_full,properties,first_day,available)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(source,account,report) DO UPDATE SET
        last_success=excluded.last_success,last_error=null,newest_day=excluded.newest_day,
        available=excluded.available,first_day=excluded.first_day,complete_day=excluded.complete_day,last_full=excluded.last_full,properties=excluded.properties`,
        [...ids,started,newest,shift(end,-1),snapshot?.full ? started : last?.last_full ?? null,snapshot?.signature ?? null,firstDay ?? null,snapshot?.available ?? null]);
    } catch (e) {
      if (e.code === "LEASE_LOST") throw e;
      const message = String(e.message || e).slice(0,300);
      errors.push(source + "." + report + " " + message);
      await record(`INSERT INTO sync_state(source,account,report,last_error) VALUES($1,$2,$3,$4)
        ON CONFLICT(source,account,report) DO UPDATE SET last_error=excluded.last_error`,[...ids,message]);
    }
  }
  return errors;
}

async function run(source,mode="all") {
  await require("./actions").recover();
  await config.refresh(true);
  const sources = source ? [source] : Object.keys(reports).filter(s => s === "hubspot" ? hubspot.connected() || config.account(s) : config.account(s));
  const errors = [];
  for (const s of sources) {
    if (mode==="ads" && s !== "google" && s !== "meta") continue;
    try { errors.push(...await exclusive("sync-" + s, () => syncSource(s,mode))); }
    catch(e) { errors.push(e.message); }
  }
  if (!source || source==="meta") await config.refresh(true);
  return { ok: !errors.length, errors };
}

async function freshness(source, needed = required(source)) {
  const {rows} = await pool.query(`SELECT report,last_error,first_day::text,complete_day::text AS day,
    CASE WHEN complete_day IS NOT NULL AND last_success IS NOT NULL THEN
      greatest(extract(epoch FROM now()-last_success)/3600,
        extract(epoch FROM now()-((complete_day+2)::timestamp AT TIME ZONE zone))/3600) END AS hours FROM sync_state s JOIN ad_accounts USING(source,account)
    WHERE source=$1 AND report=ANY($2::text[])`,[source,needed]);
  if (source==="meta" && needed.includes("adDays")) {
    const first = rows.find(r=>r.report==="adDays")?.first_day;
    const end = today(config.zone("meta"));
    const launch = config.get("sources").meta.launch_date;
    if (!first || (launch && (launch > end || first > metaStart(end)))) {
      return {stale:true,lagHours:null,through:null,error:"Meta ad history is incomplete. Check the launch date and sync."};
    }
  }
  const missing = rows.length !== needed.length || rows.some(r => r.last_error || r.hours == null);
  const hours = missing ? null : Math.max(...rows.map(r => Number(r.hours)));
  return { stale: missing || hours > 12, lagHours:hours, through:rows.map(r => r.day).sort()[0] || null,
    error:rows.find(r => r.last_error)?.last_error || (missing ? "Sync required" : null) };
}
async function requireFresh(source,scope) {
  const f = await freshness(source,scope === "pause" ? ["adSets","ads","adDays"] : required(source));
  if (f.stale) throw new Error(source + " data is stale. Sync first.");
}
async function prepare(...sources) {
  for (const s of sources) {
    const result = await run(s,"job");
    if (!result.ok) throw new Error(result.errors.join(", "));
    await requireFresh(s);
  }
}
async function objects(source,report,key,value) {
  if (!state[source]?.includes(report)) throw new Error("Unknown state report");
  if (key && !/^\d+$/.test(String(value))) throw new Error("Expected a numeric id");
  const {rows}=await pool.query(`SELECT data FROM synced WHERE source=$1 AND report=$2
    AND ($3::text IS NULL OR data->>$3=$4) ORDER BY data->>'name'`,[source,report,key||null,value||null]);
  return rows.map(r=>r.data);
}

async function choices() {
  const rows = async sql => (await pool.query(sql)).rows;
  return {
    adSets:await rows("SELECT data->>'id' id,data->>'name' name FROM synced WHERE source='meta' AND report='adSets' ORDER BY name"),
    googleActions: await rows(`SELECT a.data->>'name' AS name,coalesce(sum((d.data->>'allConversions')::numeric),0)::float8 AS volume
      FROM synced a LEFT JOIN synced d ON d.source='google' AND d.report='conversionDays'
        AND d.data->>'conversionActionName'=a.data->>'name' AND d.day >= (now() AT TIME ZONE d.zone)::date-29
      WHERE a.source='google' AND a.report='conversionActions' GROUP BY a.data->>'name' ORDER BY volume DESC`),
    actions: await rows(`SELECT a.key AS name,sum(a.value::numeric)::float8 AS volume
      FROM synced CROSS JOIN LATERAL jsonb_each_text(data->'actions') a
      WHERE source='meta' AND report='campaignDays' AND day >= (now() AT TIME ZONE zone)::date - 29
      GROUP BY a.key ORDER BY volume DESC`),
    campaigns: await rows("SELECT source,data->>'id' AS id,data->>'name' AS name FROM synced WHERE report='campaigns' ORDER BY name"),
    sync: await rows("SELECT source,report,last_success,last_error,newest_day::text,first_day::text,complete_day::text FROM sync_state JOIN ad_accounts USING(source,account)"),
    runs: await rows("SELECT * FROM paid_runs ORDER BY id DESC LIMIT 30"),
  };
}
module.exports = { metaLimit, objects, run, prepare, freshness, requireFresh, choices, today, shift };
if (require.main === module) require("./migrate").migrate().then(() => run()).then(r => {
  if (!r.ok) throw new Error(r.errors.join(", "));
}).finally(() => pool.end());
