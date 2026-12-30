"use strict";

const { pool } = require("./database");
const config = require("./config_store");
const {rangeStart,RANGES}=require("./channels");
const fields = () => config.get("sources").hubspot;
function currencies(channel) {
  const currency=config.get("sources").hubspot_currency || null;
  const adCurrency=config.currency(channel);
  const currencyWarning=!currency ? "Set the HubSpot home currency in Settings" :
    !adCurrency ? "Sync the ad account currency" :
    currency!==adCurrency ? `HubSpot uses ${currency}. Ad spend uses ${adCurrency}.` : null;
  return {currency,adCurrency,currencyWarning};
}
const portalId = () => fields().portal_id;
const dealUrl = id => portalId() ? `https://app.hubspot.com/contacts/${encodeURIComponent(portalId())}/record/0-3/${encodeURIComponent(id)}` : null;

async function query(channel, range, select) {
  const h = fields();
  const since = "$6::date::timestamp AT TIME ZONE $7";
  return (await pool.query(`WITH matched AS (
    SELECT data,nullif(data->'properties'->>'createdate','')::timestamptz created,
      nullif(data->'properties'->>$3,'')::timestamptz qualified,nullif(data->'properties'->>'closedate','')::timestamptz closed,
      coalesce(nullif(data->'properties'->>'amount_in_home_currency','')::numeric,nullif(data->'properties'->>'amount','')::numeric,0) amount,${since} AS start_at
    FROM synced WHERE source='hubspot' AND report='deals' AND
      (data->'properties'->>$1=$4 OR ($5 AND EXISTS (SELECT FROM unnest(string_to_array(data->'properties'->>$2,';')) t WHERE trim(t)=$4)))
  ), events AS (SELECT *,created>=start_at AS made,qualified>=start_at AS qual,
    closed>=start_at AND (data->>'won')::boolean AS won,
    closed>=start_at AND (data->>'lost')::boolean AS lost FROM matched)
    ${select} FROM events WHERE made OR qual OR won OR lost
    ${select.includes("data,") ? "ORDER BY greatest(CASE WHEN made THEN created END,CASE WHEN qual THEN qualified END,CASE WHEN won OR lost THEN closed END) DESC LIMIT 2000" : ""}`,
    [h.first_source_field,h.source_field,h.qualified_date_field,h.channel_values[channel],h.mode==="any",await rangeStart(channel,RANGES[range]),config.zone(channel)])).rows;
}
async function roiForChannel(channel,range) {
  const h = fields(), channelDetail = h.channel_values[channel];
  if (!channelDetail || !config.account("hubspot") || !h.first_source_field) return null;
  const [r] = await query(channel,range,`SELECT
    round(coalesce(sum(amount) FILTER(WHERE made),0))::float8 pipeline,count(*) FILTER(WHERE made)::int "pipelineDeals",
    round(coalesce(sum(amount) FILTER(WHERE qual),0))::float8 "qualifiedPipeline",count(*) FILTER(WHERE qual)::int "qualifiedDeals",
    round(coalesce(sum(amount) FILTER(WHERE won),0))::float8 revenue,count(*) FILTER(WHERE won)::int "wonDeals",
    count(*) FILTER(WHERE lost)::int "lostDeals"`);
  if (!await qualifiedAvailable()) r.qualifiedPipeline=r.qualifiedDeals=null;
  const closed = r.wonDeals + r.lostDeals;
  return { ...r,...currencies(channel), start:await rangeStart(channel,RANGES[range]),channelDetail, mode:h.mode, winRate:closed ? r.wonDeals/closed : null,
    freshness: await require("./sync").freshness("hubspot",["deals"]) };
}
async function dealsForChannel(channel,range) {
  const d = fields().display;
  if (!config.account("hubspot") || !fields().first_source_field) return [];
  return (await query(channel,range,"SELECT data,round(amount)::float8 amount,made,qual,won,lost")).map(r => {
    const p = r.data.properties;
    return { currency:currencies(channel).currency,dealId:r.data.id,url:dealUrl(r.data.id),name:p.dealname,amount:r.amount,stage:p.stage || p.dealstage || null,
      owner:p.owner || p.hubspot_owner_id || null,leadSourceDetail1:p[d.source_detail_1] || null,
      firstLeadSourceDetail1:p[d.first_source_detail_1] || null,leadSourceDetail2:p[d.source_detail_2] || null,
      firstLeadSourceDetail2:p[d.first_source_detail_2] || null,utmContent:p[d.utm_content] || null,
      inCreated:!!r.made,inQualified:!!r.qual,inWon:!!r.won,inLost:!!r.lost };
  });
}
async function qualifiedAvailable() {
  const h=fields();
  const known=await pool.query(`SELECT EXISTS (SELECT FROM synced WHERE source='hubspot' AND report='deals'
    AND data->'properties'->>$1 IS NOT NULL) OR EXISTS (SELECT FROM sync_state WHERE source='hubspot'
    AND report='deals' AND $1=ANY(available)) AS ok`,[h.qualified_date_field]);
  return known.rows[0].ok;
}
module.exports = { currencies,qualifiedAvailable, roiForChannel,dealsForChannel,portalId,dealUrl,get CHANNEL_DETAIL() { return fields().channel_values; } };
