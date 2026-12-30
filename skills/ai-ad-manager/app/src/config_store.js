"use strict";

const { z } = require("zod");
const { transaction, pool } = require("./database");
const defaults = {
  adjustments: require("../clients/google-ads/adjustments.json"),
  testers_build: require("../clients/google-ads/testers_build.json"),
  sources: require("../clients/sources.json"),
  utm_registry: require("../clients/utm_registry.json"),
  client: require("../clients/google-ads/client.config.json"),
  core_automation: require("../clients/google-ads/core_automation.json"),
};
const id = z.string().regex(/^\d{1,30}$/);
const text = z.string();
const url = text.url().regex(/^https?:\/\//);
const field = text.regex(/^[a-zA-Z0-9_]+$/).nullable();
const day = text.date().or(z.literal(""));
const fields = {
  hubspot_currency: text.trim().toUpperCase().regex(/^([A-Z]{3})?$/),
  client_key:text.regex(/^[a-zA-Z0-9_-]+$/),source:text.regex(/^[a-z0-9-]+$/),medium:text.regex(/^[a-z0-9-]+$/),
  site: url.or(z.literal("")), signup_url: url.or(z.literal("")), landing_page_url: url.or(z.literal("")),
  default_ad_set: z.object({ id: id.nullable(), name: text.nullable() }).strict(),
  always_video_ad_sets: z.array(id), conversion_action: text.regex(/^[a-zA-Z0-9_.]*$/),
  mode: z.enum(["first", "any"]), first_source_field: field, source_field: field, qualified_date_field: field,
  display: z.object(Object.fromEntries(Object.keys(defaults.sources.hubspot.display).map(k => [k, field]))).strict(),
  launch_date: day, since: day,
  adSets: z.record(id, z.object({ slug: text.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(24),
    group: text.optional(), name: text.optional(), campaign: text.optional(), note: text.optional(), status: text.optional() }).strict()),
  watch_campaigns: z.array(z.object({ id, name: text }).strict()),
  adjust_other_campaigns: z.record(z.object({ id, name: text }).strict()),
  allowed: z.array(z.object({ url, proven: z.boolean().optional(), evidence: text.optional() }).strict()),
  by_ad_group: z.record(url), segments: z.array(z.object({ name: text, match: text, pages: z.array(url).min(1) }).strict()),
  competitor_policy: z.enum(["refuse","safe_copy"]), min_confidence: z.number().min(0).max(1),
  max_daily_shift_pct: z.number().min(0).max(1), max_total_daily_budget: z.number().positive(),
  min_impressions:z.number().int().positive(), lookback_days:z.number().int().min(7).max(90),
  minImpressions:z.number().int().positive(), activeCap:z.number().int().positive(),
  maxPausesPerRun:z.number().int().nonnegative(),maxCapPausesPerRun:z.number().int().nonnegative(),
  peerCtrRatio:z.number().min(0).max(1),minPeerAds:z.number().int().positive(),
  testing_share:z.number().min(0).max(1),winners_share:z.number().min(0).max(1),
  max_writes_per_run:z.number().int().nonnegative(),max_api_operations_per_run:z.number().int().nonnegative(),
  fallback_better_than_avg:z.number().min(1),group_writeoff_days:z.number().int().min(7).max(60),
  waste_min_spend:z.number().positive(),cpa_multiple:z.number().min(1),location_code:z.number().int().positive(),min_search_volume:z.number().int().nonnegative(),
  max_keywords: z.number().int().min(1).max(80),
};
function schema(value, key) {
  if (value === null) return z.null();
  if (Object.hasOwn(fields, key)) return fields[key];
  if (key.endsWith("_id")) return id.or(z.literal(""));
  if (Array.isArray(value)) return z.array(text);
  if (typeof value === "boolean") return z.boolean();
  if (typeof value === "number") return z.number().finite().nonnegative();
  if (typeof value === "string") return text;
  return z.object(Object.fromEntries(Object.entries(value).map(([k,v]) => [k, schema(v,k)]))).strict();
}
const schemas = Object.fromEntries(Object.entries(defaults).map(([k,v]) => [k, schema(v,k)]));
const strings = z.array(text);
const campaign = z.object({ daily_budget:z.number().positive(),tracking_url_template:text,
  target_impression_share:z.object({location:text,fraction:z.number().positive().max(1),cpc_ceiling:z.number().positive()}).strict()
}).strict();
const angle = z.object({headlines:strings,descriptions:strings,pinned_h2:strings.optional()}).strict();
schemas.testers_build = z.object({
  campaigns:z.object({testing:campaign,winners:campaign}).strict().nullable(),
  shared_negative_lists:strings,
  negatives:z.object({phrase_both:strings,exact_testers_only:strings,phrase_winners_only:strings,
    phrase_testers_ad_groups:z.object({terms:strings,except_ad_groups:strings.optional()}).strict().optional()}).strict(),
  ad_groups:z.array(z.object({name:text,keywords:strings,paths:strings.max(2),angles:z.array(angle).length(2),
    pages:z.object({proven:url,challenger:url}).strict()}).strict()),
}).strict();
const match = z.enum(["EXACT","PHRASE","BROAD"]);
const keyword = z.object({text,match}).strict();
schemas.adjustments = z.record(text.regex(/^\d{4}-\d\d-\d\d_[\w.-]+\.json$/),z.object({
  campaign:text,_doc:text.optional(),add_keywords:z.record(z.array(text.or(keyword))).optional(),
  remove_campaign_negatives:z.array(keyword).optional(),
  add_ad_group_negatives:z.object({terms:strings,except_ad_groups:strings.optional(),match}).strict().optional(),
  create_ad_groups:z.array(schemas.testers_build.shape.ad_groups.element.extend({ad_group_negatives:strings.optional()})).optional(),
}).strict());
schemas.core_automation = schemas.core_automation.extend({
  campaigns: z.record(id, z.object({ label: text, role: text, enabled:z.boolean().optional(), negatives: z.boolean(), hubspot: z.array(text).optional() }).strict()),
  negatives: schemas.core_automation.shape.negatives.extend({ match_type: z.literal("EXACT") }),
});
schemas.client = schemas.client.extend({
  agent: schemas.client.shape.agent.extend({ paused: text.optional(), resumed_on: day.optional() }),
  landing_pages: schemas.client.shape.landing_pages.extend({ price_intent: text.optional() }),
  seed: schemas.client.shape.seed.extend({ match_type: z.enum(["PHRASE","BROAD"]) }),
});
function merge(old, patch,shape) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out = { ...old };
  for (const [k,v] of Object.entries(patch)) {
    if (["__proto__","constructor","prototype"].includes(k)) throw new Error("Invalid key " + k);
    if (shape instanceof z.ZodRecord && v===null) {
      if (!shape.keySchema.safeParse(k).success) throw Error("Invalid record key "+k);
      delete out[k];
    } else out[k] = merge(old?.[k],v,shape instanceof z.ZodRecord ? shape.valueSchema : shape?.shape?.[k]);
  }
  return out;
}
let warnings = {}, hasConversion=false;
let current = defaults, accounts = {}, loaded = 0;
const get = name => current[name];
function account(name) {
  const fallback = { meta: process.env.META_AD_ACCOUNT_ID, google: process.env.GOOGLE_ADS_CUSTOMER_ID,
    reddit: process.env.REDDIT_AD_ACCOUNT_ID };
  return accounts[name]?.account || fallback[name] || "";
}
// Repair the stored group before applying a patch. Never repair user input.
function stored(name,value) {
  const template=defaults[name];
  const invalid=new Set();
  const data=structuredClone(merge(template,value));
  if (!data || typeof data!=="object" || Array.isArray(data)) return {data:template,invalid:[name]};
  for (;;) {
    const parsed=schemas[name].safeParse(data);
    if (parsed.success) return {data:parsed.data,invalid:[...invalid]};
    const issue=parsed.error.issues[0];
    const path=[...issue.path];
    if (issue.code==="unrecognized_keys") path.push(issue.keys[0]);
    if (!path.length) return {data:template,invalid:[name]};
    invalid.add(path.join("."));
    let dest=data,base=template;
    // A dynamic record has no template for an individual entry.
    for (const key of path.slice(0,-1)) {
      if (!Object.hasOwn(base,key) || !base[key] || Array.isArray(base[key])) break;
      dest=dest[key];base=base[key];path.shift();
    }
    const key=path[0];
    if (Object.hasOwn(base,key)) dest[key]=structuredClone(base[key]);
    else delete dest[key];
  }
}

async function refresh(force = false) {
  if (!force && loaded > Date.now() - 60000) return;
  const next = { ...defaults }, errors = {};
  for (const {name,value} of (await pool.query("SELECT name,value FROM app_config")).rows) {
    if (!Object.hasOwn(schemas,name)) continue;
    const {data,invalid}=stored(name,value);
    next[name]=data;
    if (invalid.length) errors[name]="Using template defaults or dropping unsupported entries for "+invalid.join(", ")+".";
  }
  accounts = Object.fromEntries((await pool.query("SELECT * FROM ad_accounts")).rows.map(a => [a.source,a]));
  hasConversion = await conversionSeen(next.sources.meta.conversion_action);
  current = next;
  warnings = errors;
  loaded = Date.now();
}
// Keep one stored value for the API and the Meta settings form.
function normalize(name, patch) {
  if (name !== "sources" || !patch || !Object.hasOwn(patch,"launch_date")) return patch;
  const {launch_date,...rest} = patch;
  if (rest.meta !== undefined && (!rest.meta || typeof rest.meta !== "object" || Array.isArray(rest.meta)))
    throw new Error("Expected Meta settings");
  if (rest.meta?.launch_date !== undefined && rest.meta.launch_date !== launch_date)
    throw new Error("Conflicting Meta launch dates");
  return merge(rest,{meta:{launch_date}});
}
async function update(name, patch, by) {
  patch = normalize(name,patch);
  if (!Object.hasOwn(schemas,name)) throw new Error("Unknown setting " + name);
  await transaction(async db => {
    await db.query("SELECT pg_advisory_xact_lock(88013)");
    const old = (await db.query("SELECT value FROM app_config WHERE name=$1", [name])).rows[0]?.value;
    const base=stored(name,old || {}).data;
    const next = schemas[name].safeParse(merge(base,patch,schemas[name]));
    if (!next.success) throw new Error(next.error.issues.map(e => e.path.join(".") + " " + e.message).join(", "));
    if (name === "utm_registry") for (const [key,row] of Object.entries(base.adSets || {})) {
      if (row.slug !== next.data.adSets[key]?.slug) throw new Error("An existing slug cannot change");
    }
    if (name === "client") {
      const c = next.data;
      if (c.agent.enabled || c.writes.enabled) {
        const missing = ["display_name","product_one_liner","relevance.product_context","promotion.landing_page_url","campaigns.testing_campaign_id"]
          .filter(path => !path.split(".").reduce((a,k)=>a[k],c));
        if (c.promotion.headline_pool.length<2 || c.promotion.descriptions.length<2) missing.push("two headlines and two descriptions");
        if (missing.length) throw new Error("Before enabling the agent, set " + missing.join(", "));
      }
      const ids = Object.entries(next.data.campaigns).filter(([k,v]) => k.endsWith("_id") && v).map(([,v]) => v);
      if (new Set(ids).size !== ids.length) throw new Error("Pick different campaigns");
    }
    await db.query(`INSERT INTO app_config(name,value,updated_by) VALUES($1,$2,$3)
      ON CONFLICT(name) DO UPDATE SET value=excluded.value, updated_at=now(), updated_by=excluded.updated_by`,
      [name,JSON.stringify(next.data),by]);
  });
  await refresh(true);
  return get(name);
}
async function conversionSeen(action=get("sources").meta.conversion_action) {
  if (!action) return false;
  const {rows}=await pool.query(`SELECT EXISTS (SELECT FROM synced WHERE source='meta'
    AND report IN ('adDays','campaignDays') AND data->'actions' ? $1) seen`,[action]);
  return rows[0].seen;
}
function clientConfig() {
  const c = structuredClone(current.client);
  c.google_ads.customer_id ||= account("google").replace(/\D/g,"");
  c.google_ads.login_customer_id ||= process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || "";
  return c;
}
module.exports = { conversionSeen,hasConversion:()=>hasConversion,warnings:()=>warnings, refresh, get, all: () => current, update, account, clientConfig,
  currency: name => /^[A-Z]{3}$/.test(accounts[name]?.currency) ? accounts[name].currency : null,
  moneyPrefix: name => module.exports.currency(name) ? module.exports.currency(name)+" " : "",
  zone: name => accounts[name]?.zone || "UTC" };
