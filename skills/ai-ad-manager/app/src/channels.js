"use strict";

const { pool } = require("./database");
const sync = require("./sync");
const RANGES = { "30d":30, "90d":90, ytd:0 };

const META_METRICS = [
  { key: "spend", label: "Spend", fmt: "usd" },
  { key: "reach", label: "Reach", fmt: "int" },
  { key: "freq", label: "Avg frequency", fmt: "ratio" },
  { key: "thankyou", label: "Conversions", fmt: "int" },
];
const META_CAMPAIGN_COLS = [
  { key: "campaign_name", label: "Campaign", fmt: "text" },
  { key: "spend", label: "Spend", fmt: "usd" },
  { key: "impressions", label: "Impressions", fmt: "int" },
  { key: "clicks", label: "Link clicks", fmt: "int" },
  { key: "reach", label: "Reach", fmt: "int" },
];
const GOOGLE_METRICS = [
  { key: "spend", label: "Spend", fmt: "usd" },
  { key: "impressions", label: "Impressions", fmt: "int" },
  { key: "clicks", label: "Clicks", fmt: "int" },
  { key: "conversions", label: "Conversions", fmt: "int" },
];
const GOOGLE_CAMPAIGN_COLS = [
  { key: "campaign_name", label: "Campaign", fmt: "text" },
  { key: "spend", label: "Spend", fmt: "usd" },
  { key: "impressions", label: "Impressions", fmt: "int" },
  { key: "clicks", label: "Clicks", fmt: "int" },
  { key: "conversions", label: "Conversions", fmt: "int" },
];


async function overview(source, days) {
  const meta = source === "meta";
  const data = meta ? `SELECT day,campaign_name,spend,reach,impressions,clicks,
    coalesce((actions->>$2)::numeric,0) thankyou FROM meta_stats WHERE report='campaignDays'` :
    `SELECT s.date AS day,coalesce(c.name,s.campaign_name) campaign_name,s.cost_micros/1e6 spend,
      s.impressions,s.clicks,s.conversions FROM google.campaign_stats s LEFT JOIN google.campaign_history c ON c.id=s.id`;
  const start = sync.today(require("./config_store").zone(source));
  const args = [days ? sync.shift(start,1-days) : start.slice(0,4)+"-01-01"];
  if (meta) args.push(require("./conversions").action());
  const sums = `round(sum(spend),2)::float8 spend,sum(impressions)::float8 impressions,sum(clicks)::float8 clicks,
    ${meta ? "sum(reach)::float8 reach,round(sum(thankyou))::float8 thankyou" : "round(sum(conversions),1)::float8 conversions"}`;
  const {rows} = await pool.query(`WITH d AS (${data}) SELECT day::text,campaign_name,
    grouping(day,campaign_name) AS kind,${sums} FROM d WHERE day >= $1::date
    GROUP BY GROUPING SETS ((),(day),(campaign_name)) ORDER BY day, spend DESC`,args);
  function measures(r) {
    const spend = r.spend || 0;
    return meta ? { spend,reach:r.reach||0,thankyou:r.thankyou||0,freq:r.reach ? Math.round(r.impressions/r.reach*100)/100 : 0 }
      : { spend,impressions:r.impressions||0,clicks:r.clicks||0,conversions:r.conversions||0 };
  }
  return {
    metrics:meta ? META_METRICS.map(m => m.key==="thankyou" ? {...m,label:require("./sources").raw.meta.conversion_label} : m) : GOOGLE_METRICS,
    campaignColumns:meta ? META_CAMPAIGN_COLS : GOOGLE_CAMPAIGN_COLS,
    totals:measures(rows.find(r => r.kind===3)), byDay:rows.filter(r => r.kind===1).map(r => ({ day:r.day,...measures(r) })),
    topCampaigns:rows.filter(r => r.kind===2).slice(0,25),
    freshness:await sync.freshness(source,meta ? ["campaignDays"] : ["campaignDays","campaigns"]),
  };
}
const CHANNELS = {
  meta: { label:"Meta Ads",overview: days => overview("meta",days) },
  google: { label:"Google Ads",overview: days => overview("google",days) },
};
module.exports = { CHANNELS,RANGES };
