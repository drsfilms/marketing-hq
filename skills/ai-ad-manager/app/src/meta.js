"use strict";
const storage = require("./storage");

const config = require("./config_store");
const writes = require("./actions");
const api = require("./platforms").meta;
const GRAPH_VERSION = process.env.META_API_VERSION || "default";
// Meta uses its own minor units. Never guess a spending limit.
function minorUnit(currency=config.currency("meta")) {
  if ("CLP COP CRC HUF IDR ISK JPY KRW PYG TWD VND".split(" ").includes(currency)) return 1;
  if ("AED ARS AUD BDT BGN BOB BRL CAD CHF CNY CZK DKK EGP EUR GBP HKD ILS INR KES MOP MXN MYR NGN NOK NZD PEN PHP PKR PLN QAR RON RUB SAR SEK SGD THB TRY UAH USD UYU ZAR".split(" ").includes(currency)) return 100;
  throw Error("Unsupported Meta currency. Check the account and sync first.");
}
function accountId() {
  const raw = String(config.account("meta") || process.env.META_AD_ACCOUNT_ID || "").trim();
  if (!raw) return null;
  return raw.startsWith("act_") ? raw : `act_${raw}`;
}

const transport = () => api.connected() ? "token" : null;
const configured = () => Boolean(transport() && accountId());

// Every Graph path this module builds starts with a numeric object id (or the
// act_<digits> ad account), or is a bare "?ids=…" batch read. Refuse anything
// else, so an id that came from a request can never steer the call to a
// different Graph object or edge ("123/../me", "123?fields=…&access_token=…").
function assertGraphPath(p) {
  const s = String(p || "");
  const head = s.split(/[/?]/)[0];
  if (head === "" ? !s.startsWith("?ids=") : !/^(act_)?\d{1,30}$/.test(head)) {
    const err = new Error(`refusing Graph API path with a non-numeric object id: ${s.slice(0, 60)}`);
    err.status = 400;
    throw err;
  }
}

async function graphGet(pathAndQuery) {
  assertGraphPath(pathAndQuery);
  const [path, query] = pathAndQuery.split("?");
  const params = Object.fromEntries(new URLSearchParams(query));
  if (Object.keys(params).some(k => k.toLowerCase() === "access_token")) throw new Error("unsupported Graph param");
  if (!path) {
    const ids = params.ids.split(",");
    if (!ids.every(require("./guards").isMetaId)) throw new Error("invalid ids");
    return Object.fromEntries(await Promise.all(ids.map(async id => [id, await graphGet(id + "?fields=" + params.fields)])));
  }
  if (path.split("/").length > 2) throw new Error("unsupported Graph path");
  for (let n = 0; ; n++) {
    try { return await api.get(path, params); }
    catch (e) {
      if (n >= 3 || ![1, 2, 341].includes(Number(e.code)) && !e.meta?.is_transient) throw e;
      await new Promise(resolve => setTimeout(resolve, 1500 * 2 ** n));
    }
  }
}

// account_status: 1 = ACTIVE, 2 = DISABLED, 3 = UNSETTLED, 101 = PENDING_RISK_REVIEW, etc.
const ACCOUNT_STATUS = {
  1: "ACTIVE",
  2: "DISABLED",
  3: "UNSETTLED",
  7: "PENDING_RISK_REVIEW",
  8: "PENDING_SETTLEMENT",
  9: "IN_GRACE_PERIOD",
  100: "PENDING_CLOSURE",
  101: "CLOSED",
  201: "ANY_ACTIVE",
  202: "ANY_CLOSED",
};

// Read-only credential + reachability check. Returns a normalized status object;
// never throws to the caller (errors are captured in the result).
async function verify() {
  const acct = accountId();
  if (!configured()) {
    const error = transport()
      ? "Meta is connected, but no ad account is picked yet (Settings → Connections)."
      : "Meta is not connected (Settings → Connections).";
    return { ok: false, configured: false, error };
  }
  try {
    const a = await graphGet(
      `${acct}?fields=name,account_status,currency,timezone_name,amount_spent`
    );
    return {
      ok: true,
      configured: true,
      transport: transport(),
      creativeWrites: "token",
      account: {
        id: acct,
        name: a.name,
        status: ACCOUNT_STATUS[a.account_status] || String(a.account_status),
        currency: a.currency,
        timezone: a.timezone_name,
        // amount_spent is returned as a string in the account currency's minor
        // unit. Surface as a major-unit number for display.
        amountSpent: a.amount_spent != null ? Number(a.amount_spent) / minorUnit(a.currency) : null,
      },
    };
  } catch (err) {
    return { ok: false, configured: true, error: err.message, detail: err.meta || null };
  }
}

// Read-only: list ad sets so a launch can target an existing one (inheriting
// its targeting + budget). Budgets come back as strings in minor units.
const objects=(report,key,value)=>require("./sync").objects("meta",report,key,value);

async function listAdSets() {
  const [sets,campaigns]=await Promise.all([objects("adSets"),objects("campaigns")]);
  const byId=new Map(campaigns.map(c=>[c.id,c]));
  const body={data:sets.map(a=>({...a,campaign:byId.get(a.campaign_id)}))};
  return (body.data || []).map((a) => ({
    id: a.id,
    name: a.name,
    status: a.status,
    effectiveStatus: a.effective_status,
    dailyBudget: a.daily_budget != null ? Number(a.daily_budget) / minorUnit() : null,
    lifetimeBudget: a.lifetime_budget != null ? Number(a.lifetime_budget) / minorUnit() : null,
    campaign: a.campaign
      ? { id: a.campaign.id, name: a.campaign.name, objective: a.campaign.objective }
      : null,
  }));
}

// --- Clone read layer -------------------------------------------------------
// Everything a "duplicate a winner" flow needs to let a human PICK before any
// write: the source campaigns, the ads inside a campaign (checkboxes for which
// to bring along), and the account's audiences (include/exclude pickers).
// All read-only.

// List campaigns so one can be chosen as a duplication source. Budgets are minor
// units (cents) → major. A campaign with no daily/lifetime budget is ABO (budget
// lives on its ad sets).
async function listCampaigns() {
  const body={data:await objects("campaigns")};
  return (body.data || []).map((c) => ({
    id: c.id,
    name: c.name,
    objective: c.objective || null,
    status: c.status,
    effectiveStatus: c.effective_status,
    dailyBudget: c.daily_budget != null ? Number(c.daily_budget) / minorUnit() : null,
    lifetimeBudget: c.lifetime_budget != null ? Number(c.lifetime_budget) / minorUnit() : null,
    budgetLevel:
      c.daily_budget != null || c.lifetime_budget != null ? "campaign (CBO)" : "ad set (ABO)",
    buyingType: c.buying_type || null,
    specialAdCategories: c.special_ad_categories || [],
  }));
}

// The ad sets that make up a campaign (with budgets) — the source structure a
// clone mirrors, and the basis for "which ad set's audience/settings to copy".
async function listAdSetsInCampaign(campaignId) {
  const body={data:await objects("adSets","campaign_id",campaignId)};
  return (body.data || []).map((a) => ({
    id: a.id,
    name: a.name,
    status: a.status,
    effectiveStatus: a.effective_status,
    dailyBudget: a.daily_budget != null ? Number(a.daily_budget) / minorUnit() : null,
    lifetimeBudget: a.lifetime_budget != null ? Number(a.lifetime_budget) / minorUnit() : null,
    optimizationGoal: a.optimization_goal || null,
    billingEvent: a.billing_event || null,
  }));
}

// Every ad in a campaign, with a thumbnail + which ad set it lives in — the
// checkbox list for "which ads to duplicate into the new campaign". De-duped by
// creative so the same creative running across several ad sets shows once per ad.
async function listAdsInCampaign(campaignId) {
  const [ads,sets]=await Promise.all([objects("ads","campaign_id",campaignId),objects("adSets","campaign_id",campaignId)]);
  const byId=new Map(sets.map(a=>[a.id,a]));
  const body={data:ads.map(a=>({...a,adset:byId.get(a.adset_id)}))};
  return (body.data || []).map((ad) => {
    const c = ad.creative || {};
    const ld = c.object_story_spec?.link_data || {};
    return {
      id: ad.id,
      name: ad.name,
      status: ad.status,
      effectiveStatus: ad.effective_status,
      adSet: ad.adset ? { id: ad.adset.id, name: ad.adset.name } : null,
      creativeId: c.id || null,
      thumbnail: c.thumbnail_url || c.image_url || ld.picture || null,
      headline: ld.name || null,
      primaryText: ld.message || null,
    };
  });
}

// The ads inside a single ad set — the checkbox list for "which ads to bring
// along" when duplicating THIS ad set (the clone source).
async function listAdsInAdSet(adSetId, checkLive=false) {
  const fields =
    "id,name,status,effective_status," +
    "creative{id,thumbnail_url,image_url,object_story_spec{link_data{message,name,picture}}}";
  const body = {data:checkLive ? await api.all(adSetId+"/ads",{fields,limit:200}) : await objects("ads","adset_id",adSetId)};
  return (body.data || []).map((ad) => {
    const c = ad.creative || {};
    const ld = c.object_story_spec?.link_data || {};
    return {
      id: ad.id,
      name: ad.name,
      status: ad.status,
      effectiveStatus: ad.effective_status,
      creativeId: c.id || null,
      thumbnail: c.thumbnail_url || c.image_url || ld.picture || null,
      headline: ld.name || null,
      primaryText: ld.message || null,
    };
  });
}

// Raw targeting object for an ad set — needed by the clone write path, which must
// PATCH a full valid targeting object with only the audience fields swapped
// (Meta replaces targeting wholesale on update).
async function rawTargeting(adSetId) {
  const b = await graphGet(`${adSetId}?fields=targeting`);
  return b.targeting || {};
}

// Custom Audiences (customer lists, website/engagement, lookalikes). These are
// referenced by id and are UNION-combinable in a single ad set via
// targeting.custom_audiences: [{id}, …] — the clean "combine multiple audiences
// in one ad set" path. subtype tells you what kind (CUSTOM/LOOKALIKE/WEBSITE/…).
async function listCustomAudiences() {
  const acct = accountId();
  const fields =
    "id,name,subtype,description,approximate_count_lower_bound,approximate_count_upper_bound,delivery_status,operation_status";
  const body = await graphGet(`${acct}/customaudiences?fields=${fields}&limit=500`);
  return (body.data || []).map((a) => ({
    id: a.id,
    name: a.name,
    subtype: a.subtype || null,
    description: a.description || null,
    sizeLower: a.approximate_count_lower_bound ?? null,
    sizeUpper: a.approximate_count_upper_bound ?? null,
    deliveryStatus: a.delivery_status?.code ?? a.delivery_status ?? null,
    kind: "custom",
  }));
}

// Saved Audiences = a saved TARGETING SPEC (interests, demographics, geo, job
// titles, etc.), not an id you drop into custom_audiences. To apply one you merge
// its `targeting` into the ad set's targeting; combining several means merging
// their flexible_spec/interests. We surface the raw targeting so the write layer
// (and the reviewer) can see exactly what each contains — "ICP titles" almost
// certainly lives here as work_positions/interests.
async function listSavedAudiences() {
  const acct = accountId();
  const fields = "id,name,description,targeting,approximate_count_lower_bound,approximate_count_upper_bound";
  const body = await graphGet(`${acct}/saved_audiences?fields=${fields}&limit=500`);
  return (body.data || []).map((a) => {
    const t = a.targeting || {};
    // A compact human summary of what the saved spec targets, for the picker.
    const summary = [];
    if (t.geo_locations?.countries?.length) summary.push(`geo: ${t.geo_locations.countries.join(", ")}`);
    const interests = (t.flexible_spec || []).flatMap((f) => [
      ...(f.interests || []).map((i) => i.name),
      ...(f.work_positions || []).map((i) => i.name),
      ...(f.industries || []).map((i) => i.name),
    ]);
    if (interests.length) summary.push(`detail: ${interests.slice(0, 8).join(", ")}${interests.length > 8 ? "…" : ""}`);
    if (t.custom_audiences?.length) summary.push(`+${t.custom_audiences.length} custom aud`);
    return {
      id: a.id,
      name: a.name,
      description: a.description || null,
      sizeLower: a.approximate_count_lower_bound ?? null,
      sizeUpper: a.approximate_count_upper_bound ?? null,
      targeting: t,
      summary: summary.join(" · ") || "(no targeting summary)",
      kind: "saved",
    };
  });
}

// --- Writes ---------------------------------------------------------------
// GUARDED: real writes happen only when ACTUATOR_LIVE === "true". Otherwise
// every write is a dry-run that returns the exact payload it WOULD have sent,
// so a launch can be reviewed end-to-end without touching the account.

// Ad status on approval. Dashboard approval IS the single control gate (a
// launch-PAUSED + manual-activate double approval is redundant), so an approved ad ships ACTIVE and begins delivering/spending
// immediately. Flip to "PAUSED" here to restore the two-gate behavior.
const LAUNCH_AD_STATUS = "ACTIVE";

const live = () => writes.live("manual");

async function graphPost(path, body, { version, scope = "manual" } = {}) {
  assertGraphPath(path);
  if (version && !/^v?\d{1,3}\.\d{1,2}$/.test(String(version))) throw new Error(`bad Graph API version ${version}`);
  if (version && "v" + version.replace(/^v/, "") !== GRAPH_VERSION) throw new Error("Use META_API_VERSION for the whole app");
  if (path.startsWith("act_") && path.split("/")[0] !== accountId()) throw new Error("Meta account changed");
  return writes.send("meta", accountId(), scope, path, body, async () => {
    const result = await api.post(path, body);
    if (path.endsWith("/adimages") && !Object.values(result.images||{}).some(i=>i.hash)
        || /^\d+$/.test(path) && result.success !== true && !result.id
        || /\/(adcreatives|ads|advideos)$/.test(path) && !result.id ||
        path.endsWith("/copies") && !(result.id || result.copied_ad_id || result.copied_adset_id || result.copied_ad_set_id || result.ad_object_ids?.length)) {
      throw Object.assign(new Error("Meta returned no id"), { sent: null });
    }
    return result;
  });
}

// Resolve the Facebook Page a new ad should use. Preference order:
//   1) inherit from an existing ad in the target ad set (same page as siblings)
//   2) explicit META_PAGE_ID config
//   3) the ad account's first promotable page
async function pageIdForAdSet(adSetId) {
  try {
    const body = await graphGet(
      `${adSetId}/ads?fields=creative{object_story_spec{page_id},effective_object_story_id}&limit=5`
    );
    for (const ad of body.data || []) {
      const c = ad.creative || {};
      const pid =
        c.object_story_spec?.page_id ||
        (c.effective_object_story_id ? String(c.effective_object_story_id).split("_")[0] : null);
      if (pid) return pid;
    }
  } catch {
    /* fall through */
  }
  if (process.env.META_PAGE_ID) return process.env.META_PAGE_ID;
  try {
    const body = await graphGet(`${accountId()}?fields=promote_pages{id,name}`);
    const pid = body?.promote_pages?.data?.[0]?.id;
    if (pid) return pid;
  } catch {
    /* give up -> null */
  }
  return null;
}

// Read-only: what pages can this account promote, and which resolves for an ad
// set. Used to diagnose page selection before any write.
async function pagesInfo(adSetId) {
  const out = { promotePages: [], resolvedForAdSet: null };
  try {
    const b = await graphGet(`${accountId()}?fields=promote_pages{id,name}`);
    out.promotePages = (b?.promote_pages?.data) || [];
  } catch (e) {
    out.promotePagesError = e.message;
  }
  if (adSetId) out.resolvedForAdSet = await pageIdForAdSet(adSetId);
  return out;
}

// --- Ruleset A11: CTA mapping ------------------------------------------------
// Accept either a native Meta enum or a human label; map labels per the ruleset
// ("Book a demo" -> LEARN_MORE, "Sign up" -> SIGN_UP). Default LEARN_MORE.
// Labels are checked BEFORE enums: "Get started" uppercases to GET_STARTED,
// which Meta rejects (#100) on asset_feed_spec creatives — it must become SIGN_UP.
// Only enums Meta listed as allowed for our creatives pass through as-is.
const META_CTA_ENUMS = new Set([
  "LEARN_MORE", "SIGN_UP", "CONTACT_US", "DOWNLOAD", "SHOP_NOW",
]);
const CTA_LABEL_MAP = {
  "book a demo": "LEARN_MORE",
  "learn more": "LEARN_MORE",
  "sign up": "SIGN_UP",
  "sign up for free": "SIGN_UP",
  "get started": "SIGN_UP",
  "get started free": "SIGN_UP",
};
function resolveCta(cta) {
  if (!cta) return "LEARN_MORE";
  // "GET_STARTED" and "Get started" both normalize to the label "get started".
  const label = String(cta).trim().toLowerCase().replace(/[_\s]+/g, " ");
  if (CTA_LABEL_MAP[label]) return CTA_LABEL_MAP[label];
  const enumish = label.toUpperCase().replace(/ /g, "_");
  if (META_CTA_ENUMS.has(enumish)) return enumish;
  return "LEARN_MORE";
}

// --- UTM convention (see docs/utm_naming_convention.md) ----------------------
// utm_campaign carries the AD SET — the level that actually holds the audience —
// not the campaign group. The slug comes from Settings under UTM registry keyed on AD SET
// ID, and is never derived from a name at runtime nor inherited from sibling ads.
//
//   utm_source   = meta-ads       (constant)
//   utm_medium   = paid-social    (constant)
//   utm_campaign = <adset slug>   registry lookup on ad set id
//   utm_content  = <ad name slug>
//   fbadset      = {{adset.id}}   Meta substitutes at click time. Machine truth:
//                                 true ad-set attribution stays recoverable even
//                                 if a slug is ever wrong again.
//
// Both mechanisms this replaces were bugs. The campaign-name fallback stamped the
// group ("cold-prospecting", "retargeting") into utm_campaign, and sibling
// inheritance copied whatever the neighbours had — which on every clone dragged
// the SOURCE ad set's slug into the destination (a 90-day retargeting slug
// landing in the 30-day ad set).
//
// An unregistered ad set is therefore a HARD FAIL, not a guess: an ad that cannot
// be attributed should not ship. When utm_campaign feeds a curated CRM
// enumeration (e.g. a HubSpot lead source detail property), a slug with no
// matching dropdown option fragments reporting, which is why new slugs are a
// deliberate two-step.
// Emitted via Meta's url_tags so link_data.link stays the clean landing page.

function slug(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "");
}
function buildUtm({ source, medium, campaign, content }) {
  return `utm_source=${source}&utm_medium=${medium}&utm_campaign=${campaign}&utm_content=${content}&fbadset={{adset.id}}`;
}
// Ad set IDs are compared as STRINGS: Meta's ids exceed Number.MAX_SAFE_INTEGER
// and silently corrupt if they ever round-trip through a JS number.
function utmRegistryEntry(adSetId) {
  const key = String(adSetId == null ? "" : adSetId).trim();
  if (!key) return null;
  return config.get("utm_registry").adSets[key] || null;
}
// Resolve the url_tags for an ad landing in `adSetId`. Throws on an unregistered
// ad set so the slug stays a decision rather than a derivation.
function utmTagsForAdSet(adSetId, adName) {
  const entry = utmRegistryEntry(adSetId);
  if (!entry || !entry.slug) {
    throw new Error(
      `Ad set ${adSetId} has no utm_campaign slug in Settings under UTM registry — refusing to launch an ` +
        `unattributable ad. Add an entry (slug + group), create the matching CRM dropdown option if ` +
        `utm_campaign feeds one, then retry. See docs/utm_naming_convention.md.`
    );
  }
  const { source, medium } = config.get("utm_registry").constants;
  return {
    tags: buildUtm({ source, medium, campaign: entry.slug, content: slug(adName) }),
    slug: entry.slug,
    group: entry.group || null,
    adSetName: entry.name || null,
  };
}
// The registry is keyed on ad set ID so a rename can't silently change a slug — but
// a rename is also exactly how a slug goes stale: an ad set registered under one
// audience and later renamed for another keeps the old slug. So a push refuses to run when the live ad set name
// no longer matches the one the slug was assigned under.
async function assertUtmRegistryCurrent(adSetId) {
  const entry = utmRegistryEntry(adSetId);
  if (!entry || !entry.name) return;
  const { name } = await graphGet(`${adSetId}?fields=name`);
  if (name && name !== entry.name) {
    throw new Error(
      `Ad set ${adSetId} is now named "${name}", but its utm_campaign slug "${entry.slug}" was assigned ` +
        `when it was "${entry.name}". Confirm the slug still fits (and exists in your CRM dropdown, if any), ` +
        `update the entry in Settings under UTM registry, then retry.`
    );
  }
}

// Ruleset A13: clean display link (host without www).
function cleanHost(url) {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return (require("./sources").brand.site || "").replace(/^https?:\/\/(www\.)?/, "").replace(/\/.*$/, "");
  }
}

// Inherit the campaign name (for utm_campaign) and Instagram identity from the
// target ad set / its existing ads.
async function campaignNameForAdSet(adSetId) {
  try {
    const b = await graphGet(`${adSetId}?fields=campaign{name}`);
    return b?.campaign?.name || null;
  } catch {
    return null;
  }
}
// The Instagram identity is linked to the PAGE (not the ad account). Prefer the
// page's connected IG business account.
async function igForPage(pageId) {
  if (!pageId) return null;
  try {
    const b = await graphGet(
      `${pageId}?fields=connected_instagram_account{id,username},instagram_business_account{id,username}`
    );
    const ig = b?.connected_instagram_account || b?.instagram_business_account;
    return ig ? { id: ig.id, username: ig.username } : null;
  } catch {
    return null;
  }
}

// Ad-account-level IG accounts (usually empty for this account — kept as a fallback).
async function igAccounts() {
  const out = [];
  try {
    const b = await graphGet(`${accountId()}/instagram_accounts?fields=id,username`);
    for (const a of b.data || []) out.push({ id: a.id, username: a.username });
  } catch {
    /* fall through */
  }
  return out;
}

async function igActorForAdSet(adSetId, pageId) {
  // 1) inherit from an existing ad in the ad set
  try {
    const b = await graphGet(
      `${adSetId}/ads?fields=creative{instagram_actor_id,object_story_spec{instagram_actor_id}}&limit=5`
    );
    for (const ad of b.data || []) {
      const c = ad.creative || {};
      const ig = c.instagram_actor_id || c.object_story_spec?.instagram_actor_id;
      if (ig) return ig;
    }
  } catch {
    /* fall through */
  }
  // 2) explicit config
  if (process.env.META_IG_ACTOR_ID) return process.env.META_IG_ACTOR_ID;
  // 3) the page's connected IG account
  const page = await igForPage(pageId);
  if (page?.id) return page.id;
  // 4) ad-account IG accounts fallback
  const accts = await igAccounts();
  if (accts.length) {
    const brand = String(require("./sources").brand.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const own = brand && accts.find((a) => (a.username || "").toLowerCase().includes(brand));
    return (own || accts[0]).id;
  }
  return null;
}

// Ad-set + campaign context for the approval view: goal, objective, budget,
// audiences (included + excluded), geo, schedule. Graceful on error/block.
async function adSetContext(adSetId) {
  try {
    const a = await graphGet(
      `${adSetId}?fields=name,optimization_goal,billing_event,daily_budget,lifetime_budget,` +
        `start_time,end_time,targeting,promoted_object,campaign{name,objective,daily_budget,lifetime_budget}`
    );
    const t = a.targeting || {};
    const money = (v) => (v != null ? Number(v) / minorUnit() : null);
    const auds = [
      ...(t.custom_audiences || []).map((x) => ({ id: x.id, name: x.name || x.id, type: "included" })),
      ...(t.excluded_custom_audiences || []).map((x) => ({ id: x.id, name: x.name || x.id, type: "excluded" })),
    ];
    const adSetBudget = money(a.daily_budget) ?? money(a.lifetime_budget);
    const campBudget = money(a.campaign?.daily_budget) ?? money(a.campaign?.lifetime_budget);
    return {
      name: a.name,
      optimizationGoal: a.optimization_goal || null,
      billingEvent: a.billing_event || null,
      dailyBudget: adSetBudget ?? campBudget,
      budgetLevel: adSetBudget != null ? "ad set" : campBudget != null ? "campaign (CBO)" : "unknown",
      geo: t.geo_locations?.countries || [],
      locales: t.locales || [],
      audiences: auds,
      campaign: a.campaign ? { name: a.campaign.name, objective: a.campaign.objective } : null,
      start: a.start_time || null,
      end: a.end_time || null,
    };
  } catch (e) {
    return { error: e.message };
  }
}

// Diagnostic for /api/meta/placements — inspect the ad set's real placements and
// the customization rules a 3-size push WOULD build, so coverage can be verified
// before spending a live push. sizeKeys defaults to all three sizes.
async function placementPlan(adSetId, sizeKeys) {
  const keys = sizeKeys && sizeKeys.length ? sizeKeys : ["square", "vertical", "horizontal"];
  const placements = await placementsForAdSet(adSetId);
  const rules = computeCustomizationRules(placements, keys);
  // Verify coverage: does the union of rule positions equal the targeted set?
  const covered = new Set();
  for (const r of rules) {
    for (const [k, v] of Object.entries(r.customization_spec)) {
      if (k.endsWith("_positions")) for (const pos of v) covered.add(`${k}:${pos}`);
    }
  }
  const targeted = new Set();
  for (const platform of placements.platforms) {
    const field = PLATFORM_POSITION_FIELD[platform];
    for (const pos of placements.positions[platform] || []) targeted.add(`${field}:${pos}`);
  }
  const missing = [...targeted].filter((x) => !covered.has(x));
  return {
    adSetId,
    sizeKeys: keys,
    placements,
    rules,
    coverage: { targeted: targeted.size, covered: covered.size, missing },
    complete: missing.length === 0,
  };
}

// Diagnostic for the /api/meta/instagram endpoint.
async function instagramInfo(adSetId) {
  const pageId = await pageIdForAdSet(adSetId);
  const [fromPage, fromAccount] = await Promise.all([igForPage(pageId), igAccounts()]);
  const resolved = await igActorForAdSet(adSetId, pageId);
  return { pageId, fromPage, fromAccount, resolved };
}

async function uploadImageHash(key) {
  const bytes = await storage.getObjectBuffer(key);
  const b64 = bytes.toString("base64");
  const out = await graphPost(`${accountId()}/adimages`, { bytes: b64 });
  const first = out.images && Object.values(out.images)[0];
  if (!first?.hash) throw new Error("no image_hash returned from /adimages");
  return first.hash;
}

async function createCreativeAndAd({ acct, spec, adSetId, name, status, version }) {
  const creative = await graphPost(`${acct}/adcreatives`, spec, { version });
  const ad = await graphPost(`${acct}/ads`, { name, adset_id: adSetId, creative: { creative_id: creative.id }, status }, { version });
  return { creativeId: creative.id, adId: ad.id, via: "token" };
}

// Pre-flight: how many ads already exist in the ad set (Meta caps at 50).
async function adCountForAdSet(adSetId) {
  try {
    const b = await graphGet(`${adSetId}/ads?fields=id&limit=100`);
    return (b.data || []).length;
  } catch {
    return null; // unknown; don't block on a read failure
  }
}

// Ruleset intent still NOT wired into the live API payload (creative-enhancement
// toggles — field names are Meta-API-version sensitive). Surfaced for review.
function rulesetIntent() {
  return {
    creativeEnhancements: {
      note: "degrees_of_freedom_spec.creative_features_spec — VERIFY field names against live Graph API before wiring",
      on: ["branding / standard_enhancements", "visual touch-ups", "music", "animation"],
      off: ["text overlays", "text improvements", "website highlights", "auto-generated video"],
    },
  };
}

// Resolve creative images to what the payload needs, from either object-storage
// KEYS (the new path) or raw URLs (legacy/external).
//
// and upload the bytes straight to /adimages for a permanent image_hash. That way
// Meta never depends on the expiring URL: the hash outlives it.
//   pkg.imageKeys = { square, vertical, horizontal }  → 3-size, storage-backed
//   pkg.imageKey  = "creatives/…png"                  → single, storage-backed
//   pkg.images / pkg.imageUrl                         → legacy raw-URL path
async function resolveImages(pkg, isLive, { pageId = null } = {}) {
  const keys = pkg.imageKeys || {};
  const sizeKeys = ["square","vertical","horizontal"].filter(size=>keys[size]);
  if (sizeKeys.length > 1) {
    const hashes = {};
    for (const size of sizeKeys) hashes[size] = isLive ? await uploadImageHash(keys[size]) : `<image_hash:${size}>`;
    return {mode:"multi",sizeKeys,hashes};
  }
  const key = pkg.imageKey || keys[sizeKeys[0]];
  if (!key) return {mode:"none"};
  return {mode:"single",imageHash:isLive ? await uploadImageHash(key) : "<image_hash:single>"};
}

// --- 3-size placement asset customization ------------------------------------
// LESSON (subcode 1487390 "Adcreative Create Failed"): the previous approach was
// wrong two ways. (1) `customization_spec:{is_default:true}` is invalid — per
// Meta's reference, is_default is a MULTI-LANGUAGE-only rule field, never a
// placement selector. (2) For placement customization the union of all rules'
// customization_specs must cover EVERY placement the ad set is eligible to
// deliver to; an uncovered placement fails the create. So instead of hard-coding
// narrow rules, we read the ad set's ACTUAL targeted placements and partition
// them across the supplied images — guaranteeing full coverage with only valid
// positions (they came from the live ad set).

// Which image size best serves each placement position. Anything not listed
// falls to "square" (feed + the catch-all bucket). If the horizontal image is
// absent, its positions are reassigned to square at build time.
const POSITION_BUCKET = {
  facebook: {
    story: "vertical", facebook_reels: "vertical", facebook_reels_overlay: "vertical",
    right_hand_column: "horizontal", instream_video: "horizontal", search: "horizontal",
    // feed, marketplace, video_feeds, profile_feed, biz_disco_feed, notification → square
  },
  instagram: {
    story: "vertical", reels: "vertical",
    // stream, explore, explore_home, profile_feed, ig_search, profile_reels → square
  },
  audience_network: {
    classic: "horizontal", rewarded_video: "horizontal",
  },
  messenger: {
    story: "vertical",
    // messenger_home, inbox, sponsored_messages → square
  },
};

// Conservative full position set per platform — used ONLY when the ad set uses
// automatic (Advantage+) placements and therefore doesn't enumerate positions.
// Every position here must be a valid enum or the create fails, so keep it to
// well-established positions. NOTE: VIDEO-ONLY placements are deliberately
// excluded (see VIDEO_ONLY_POSITIONS) — these are IMAGE ads, and listing a
// video-only slot makes Meta warn "won't deliver to this placement" (e.g.
// Audience Network rewarded video). Video ads use their own rules (createVideoAd).
const DEFAULT_POSITIONS = {
  facebook: ["feed", "right_hand_column", "marketplace", "video_feeds", "story", "search", "facebook_reels"],
  instagram: ["stream", "story", "explore", "reels", "profile_feed", "explore_home"],
  audience_network: ["classic"],
  messenger: ["messenger_home", "story"],
};

// Video-only placements a SINGLE_IMAGE ad can't serve — filtered out of every
// customization rule (even when an ad set explicitly targets them) so Meta never
// flags "change the media for this placement to a video".
const VIDEO_ONLY_POSITIONS = {
  facebook: new Set(["instream_video"]),
  audience_network: new Set(["rewarded_video"]),
  instagram: new Set(),
  messenger: new Set(),
};

const PLATFORM_POSITION_FIELD = {
  facebook: "facebook_positions",
  instagram: "instagram_positions",
  audience_network: "audience_network_positions",
  messenger: "messenger_positions",
};

// Read the ad set's real targeted placements. publisher_platforms/​*_positions
// absent means "automatic placements" (Advantage+) → deliver to all → we fill
// from DEFAULT_POSITIONS so the rules still cover the whole surface. Video-only
// positions are dropped (image ads can't serve them).
async function placementsForAdSet(adSetId) {
  const b = await graphGet(`${adSetId}?fields=targeting`);
  const t = b.targeting || {};
  const platforms =
    t.publisher_platforms && t.publisher_platforms.length
      ? t.publisher_platforms
      : ["facebook", "instagram", "audience_network", "messenger"];
  const automatic = !(t.publisher_platforms && t.publisher_platforms.length);
  const positions = {};
  for (const p of platforms) {
    const field = PLATFORM_POSITION_FIELD[p];
    const explicit = t[field];
    const raw = explicit && explicit.length ? explicit : DEFAULT_POSITIONS[p] || [];
    const videoOnly = VIDEO_ONLY_POSITIONS[p] || new Set();
    positions[p] = raw.filter((pos) => !videoOnly.has(pos));
  }
  // A platform left with zero image-eligible positions drops out entirely.
  const keptPlatforms = platforms.filter((p) => (positions[p] || []).length > 0);
  for (const p of Object.keys(positions)) if (!keptPlatforms.includes(p)) delete positions[p];
  return { platforms: keptPlatforms, positions, automatic };
}

// Partition a placement map across the available image sizes and emit one
// asset_customization_rule per non-empty bucket. Coverage is exact: every
// targeted position lands in exactly one rule, so the union == the full set.
function computeCustomizationRules(placements, sizeKeys) {
  const haveHorizontal = sizeKeys.includes("horizontal");
  const haveVertical = sizeKeys.includes("vertical");
  // bucket -> { platform -> [positions] }
  const buckets = { square: {}, vertical: {}, horizontal: {} };
  for (const platform of placements.platforms) {
    for (const pos of placements.positions[platform] || []) {
      let bucket = POSITION_BUCKET[platform]?.[pos] || "square";
      // Fall back to square when the size for a bucket wasn't supplied.
      if (bucket === "horizontal" && !haveHorizontal) bucket = "square";
      if (bucket === "vertical" && !haveVertical) bucket = "square";
      (buckets[bucket][platform] ||= []).push(pos);
    }
  }
  const rules = [];
  let priority = 1;
  // Emit square last so it reads as the primary/feed rule; order is otherwise
  // cosmetic (priority is required to be unique, not semantically ranked here).
  for (const bucket of ["vertical", "horizontal", "square"]) {
    const byPlatform = buckets[bucket];
    const platforms = Object.keys(byPlatform);
    if (!platforms.length || !sizeKeys.includes(bucket)) continue;
    const spec = { publisher_platforms: platforms };
    for (const platform of platforms) {
      spec[PLATFORM_POSITION_FIELD[platform]] = byPlatform[platform];
    }
    rules.push({ customization_spec: spec, image_label: { name: bucket }, priority: priority++ });
  }
  return rules;
}

// Read-only shape of an ad's creative for diagnosing copy failures: whether it
// uses placement asset customization, and which positions its rules cover. An
// ad whose rules under-cover its destination ad set's placements is rejected on
// copy (subcode 1487390), so this is the first thing to look at when a clone
// copies some ads and not others.
async function adCreativeShape(adId) {
  const b = await graphGet(
    `${adId}?fields=id,name,status,creative{id,asset_feed_spec,object_story_spec,image_hash}`
  );
  const c = b.creative || {};
  const afs = c.asset_feed_spec || null;
  const rules = (afs && afs.asset_customization_rules) || [];
  const covered = {};
  for (const r of rules) {
    const spec = r.customization_spec || {};
    for (const [platform, field] of Object.entries(PLATFORM_POSITION_FIELD)) {
      for (const pos of spec[field] || []) (covered[platform] ||= new Set()).add(pos);
    }
  }
  return {
    adId: b.id,
    name: b.name,
    status: b.status,
    creativeId: c.id || null,
    customized: !!rules.length,
    imageCount: (afs && afs.images && afs.images.length) || (c.image_hash ? 1 : 0),
    ruleCount: rules.length,
    coveredPositions: Object.fromEntries(Object.entries(covered).map(([k, v]) => [k, [...v]])),
  };
}

// The full creative spec behind an ad, verbatim — the input to sanitizing a
// legacy creative for re-creation.
const CREATIVE_FIELDS =
  "id,name,status,creative{id,name,object_story_id,object_story_spec,asset_feed_spec," +
  "degrees_of_freedom_spec,url_tags,image_hash,image_url,video_id,thumbnail_url," +
  "instagram_user_id,call_to_action_type,link_url,object_type,template_url_spec," +
  "effective_object_story_id,contextual_multi_ads,creative_sourcing_spec}";

async function adCreativeRaw(adId) {
  return graphGet(`${adId}?fields=${CREATIVE_FIELDS}`);
}

// Metadata for a set of video assets, batched. Meta sometimes re-mints video ids
// when a creative is re-created (the asset is duplicated behind the scenes), so
// comparing ids is meaningless — comparing duration + title is not.
async function videosInfo(ids) {
  const list = (Array.isArray(ids) ? ids : String(ids).split(",")).map((s) => String(s).trim()).filter(Boolean);
  if (!list.length) return [];
  if (list.some((id) => !/^\d{1,30}$/.test(id))) throw new Error("video ids must be numeric");
  const body = await graphGet(`?ids=${list.join(",")}&fields=id,title,length,created_time`);
  return list.map((id) => {
    const v = body[id] || {};
    return { id, title: v.title || null, length: v.length != null ? Number(v.length) : null, createdTime: v.created_time || null };
  });
}

// Are two sets of video assets the same content? Duration to the centisecond
// plus count is enough to tell a duplicated asset from a wrong one.
async function videosMatch(srcIds, cloneIds) {
  if (srcIds.length !== cloneIds.length) return { match: false, reason: `count ${srcIds.length} vs ${cloneIds.length}` };
  const [a, b] = await Promise.all([videosInfo(srcIds), videosInfo(cloneIds)]);
  const key = (v) => `${v.length == null ? "?" : v.length.toFixed(2)}`;
  const as = a.map(key).sort();
  const bs = b.map(key).sort();
  return {
    match: JSON.stringify(as) === JSON.stringify(bs) && !as.includes("?"),
    reason: `source durations ${as.join("/")} vs clone ${bs.join("/")}`,
    source: a,
    clone: b,
  };
}

// Which of an ad's destination placements its creative rules DON'T cover — the
// exact gap Meta rejects a copy on.
async function diagnoseAdCopy(adId, destAdSetId) {
  const [shape, dest] = await Promise.all([adCreativeShape(adId), placementsForAdSet(destAdSetId)]);
  const missing = [];
  if (shape.customized) {
    for (const platform of dest.platforms) {
      const have = new Set(shape.coveredPositions[platform] || []);
      for (const pos of dest.positions[platform] || []) {
        if (!have.has(pos)) missing.push(`${platform}:${pos}`);
      }
    }
  }
  return { ...shape, destAdSetId, missingCoverage: missing, wouldFailCoverage: missing.length > 0 };
}

// Build the ad creative payload from a launch package + resolved context + images.
function buildCreativeSpec(pkg, ctx, images) {
  const cta = resolveCta(pkg.cta);
  const link = pkg.link;
  // v21 uses `instagram_user_id` (the IGSID, e.g. 17841…); the older
  // `instagram_actor_id` field is deprecated and rejects that id.
  const oss = { page_id: ctx.pageId, instagram_user_id: ctx.igActor || undefined };
  const base = {
    name: `${pkg.name} — creative`,
    // Inherited from the ad set's existing ads (source/medium/campaign), with this
    // ad's utm_content swapped in — computed in createPausedAd, passed via ctx.
    url_tags: ctx.urlTags,
  };

  if (images.mode === "multi") {
    // Ruleset A1: one ad, up-to-three sizes via placement asset customization.
    // Rules are built from the ad set's REAL targeted placements (ctx.placements)
    // so their union covers every deliverable placement — the fix for subcode
    // 1487390. Each image carries an adlabel; each rule references it by name and
    // targets the exact positions assigned to that size. No is_default (that's a
    // multi-language-only field).
    const rules = computeCustomizationRules(ctx.placements, images.sizeKeys);
    // Only ship images that a rule actually references (a size with no positions
    // assigned would be an orphan asset).
    const usedLabels = new Set(rules.map((r) => r.image_label.name));
    const usedKeys = images.sizeKeys.filter((k) => usedLabels.has(k));
    return {
      ...base,
      object_story_spec: oss, // page_id (+ ig actor) so the destination resolves
      asset_feed_spec: {
        // One entry per image: a hash used for several sizes carries all their labels (Meta refuses the same hash twice).
        images: Object.values(
          usedKeys.reduce((acc, k) => {
            const h = images.hashes[k];
            (acc[h] ||= { hash: h, adlabels: [] }).adlabels.push({ name: k });
            return acc;
          }, {})
        ),
        bodies: [{ text: pkg.primaryText }],
        titles: [{ text: pkg.headline }],
        descriptions: [{ text: pkg.description || "" }],
        link_urls: [{ website_url: link, display_url: cleanHost(link) }],
        call_to_action_types: [cta],
        ad_formats: ["SINGLE_IMAGE"],
        asset_customization_rules: rules,
      },
    };
  }

  // Single image (default path).
  return {
    ...base,
    object_story_spec: {
      ...oss,
      link_data: {
        message: pkg.primaryText,
        link, // clean landing page; UTMs travel via url_tags
        name: pkg.headline,
        description: pkg.description || undefined,
        caption: cleanHost(link), // A13: clean display link
        // Storage-backed images arrive as a durable image_hash; legacy launches
        // still pass a picture URL. Exactly one is set.
        ...(images.imageHash ? { image_hash: images.imageHash } : { picture: images.pictureUrl || undefined }),
        call_to_action: { type: cta, value: { link } },
      },
    },
  };
}

// Create an ad in an existing ad set and ship it at LAUNCH_AD_STATUS (ACTIVE by
// default — dashboard approval is the single gate). Two-step: adcreative -> ad.
// Returns { dryRun, adId, creativeId, payloads, appliedRules, intent }.
async function createAd(pkg,saveVideos) {
  const acct = accountId();
  const isLive = live();
  const pageId = await pageIdForAdSet(pkg.adSetId);
  // Resolve UTMs BEFORE any other work: an unregistered ad set is a hard fail,
  // and failing on a local registry lookup is cheaper than failing after reads.
  const utm = utmTagsForAdSet(pkg.adSetId, pkg.name);
  if (pkg.urlTags && pkg.urlTags[pkg.adSetId]!==utm.tags) throw Error("UTM settings changed. Stage the ad again.");
  await assertUtmRegistryCurrent(pkg.adSetId);
  const [igActor, campaignName, adCount] = await Promise.all([
    igActorForAdSet(pkg.adSetId, pageId),
    campaignNameForAdSet(pkg.adSetId),
    adCountForAdSet(pkg.adSetId),
  ]);
  const urlTags = utm.tags;

  // Live push hard-requires a real page. Dry-run degrades to a placeholder so the
  // payload stays reviewable even if live reads are unavailable.
  if (isLive && !pageId) {
    throw new Error("No Facebook Page resolved for this ad set (set META_PAGE_ID).");
  }
  // Ruleset A16: respect Meta's 50-ad cap. The tool WARNS/blocks; it NEVER deletes.
  if (isLive && adCount != null && adCount >= 50) {
    throw new Error(
      `Ad set is at ${adCount}/50 ads (Meta cap). Delete old no-spend ads yourself, then retry — the tool never deletes ads.`
    );
  }
  const effectivePageId = pageId || "<page_id:unresolved>";
  if (pkg.mediaType === "video") {
    return createVideoAd(pkg, { saveVideos, acct, isLive, pageId: effectivePageId, igActor, campaignName, urlTags, utm, adCount });
  }
  let images = await resolveImages(pkg, isLive, { pageId });
  if (images.mode === "none") {
    throw new Error("No creative image provided (need imageKey/imageKeys from storage, or legacy imageUrl/images.{square,vertical,horizontal}).");
  }
  // 3-size path needs the ad set's real placements to build coverage-complete
  // customization rules. Reading targeting is cheap; only fetch it when needed.
  let placements = null;
  if (images.mode === "multi") {
    placements = await placementsForAdSet(pkg.adSetId);
    // asset_feed_spec creatives require an EXPLICIT Instagram identity whenever
    // the ad set delivers to Instagram (subcode 1772103) — unlike simple
    // link_data ads, which auto-use the Page on IG. A Page id is NOT accepted as
    // instagram_actor_id ("must be a valid Instagram account id"), so the only
    // fix is a real IG account id. This account's IG auto-resolve is broken
    // (no connected IG on the page or account), so fail fast with instructions
    // rather than a raw Meta error. Single-image launches don't need this.
    if (isLive && !igActor && placements.platforms.includes("instagram")) {
      throw new Error(
        "3-size (asset_feed_spec) ads need an Instagram identity because this ad set delivers to Instagram, " +
          "and none resolves for this account. Set META_IG_ACTOR_ID to the brand's Instagram account id " +
          "(a Facebook Page id is NOT accepted), or use a single-image launch (which works without it)."
      );
    }
  }

  const creativeSpec = buildCreativeSpec(
    pkg,
    { pageId: effectivePageId, igActor, campaignName, placements, urlTags },
    images
  );
  const adPayloadFor = (creativeId) => ({
    name: pkg.name,
    adset_id: pkg.adSetId,
    creative: { creative_id: creativeId },
    status: LAUNCH_AD_STATUS, // ACTIVE on approve (single-gate) — see LAUNCH_AD_STATUS
  });

  const appliedRules = {
    cta: `${pkg.cta || "(none)"} -> ${resolveCta(pkg.cta)}`,
    igActor: igActor || "(not resolved)",
    utmTags: `${urlTags} (utm_campaign="${utm.slug}" from registry · ad set ${pkg.adSetId}${utm.group ? ` · group ${utm.group}` : ""})`,
    displayLink: cleanHost(pkg.link),
    creativeMode:
      images.mode +
      (images.mode === "multi"
        ? ` (asset_feed_spec, ${creativeSpec.asset_feed_spec.asset_customization_rules.length} placement rules${
            placements?.automatic ? ", ad set = automatic placements" : ""
          }${images.mode === "multi" && !igActor ? ", IG identity UNRESOLVED (set META_IG_ACTOR_ID)" : ""})`
        : ""),
    adSetAdCount: adCount == null ? "unknown" : `${adCount}/50`,
    status: LAUNCH_AD_STATUS,
  };
  const intent = rulesetIntent();

  if (!isLive) {
    return {
      dryRun: true,
      payloads: { creative: creativeSpec, ad: adPayloadFor("<creative_id>") },
      appliedRules,
      intent,
    };
  }

  const made = await createCreativeAndAd({ acct, spec: creativeSpec, adSetId: pkg.adSetId, name: pkg.name, status: LAUNCH_AD_STATUS });
  return {
    dryRun: false,
    creativeId: made.creativeId,
    adId: made.adId,
    payloads: { creative: creativeSpec, ad: adPayloadFor(made.creativeId) },
    appliedRules: { ...appliedRules, transport: made.via },
    intent,
  };
}

// --- Video ads ------------------------------------------------------------------
// One ad, up to three videos (1:1 square, 9:16 vertical, 16:9 horizontal) placed by
// placement. Every setting below matches a video ad built by hand in Ads Manager:
// AUTOMATIC_FORMAT + PLACEMENT optimization, vertical → Stories/Reels, horizontal →
// right column + search, square → everything else (the catch-all rule), every
// Advantage+ creative feature off except native IG subtitles, contextual multi-ads
// off, and the optional site links in VIDEO_SITE_LINKS.
//
// Videos reach Meta at STAGE time (prepareVideos), not on approve: a 4K master takes
// minutes to process, and approve is a synchronous click. Meta fetches the file from a

const VIDEO_SIZES = ["square", "vertical", "horizontal"];

const VIDEO_PLACEMENTS = {
  vertical: {
    facebook: ["story", "facebook_reels", "facebook_reels_overlay"],
    instagram: ["story", "reels", "ig_search"],
    audience_network: ["classic", "rewarded_video"],
  },
  horizontal: {
    facebook: ["right_hand_column", "search"],
  },
};

const VIDEO_FEATURES_ON = ["ig_video_native_subtitle"];
const VIDEO_FEATURES_OFF = (
  "adapt_to_placement add_text_overlay ads_with_benefits advantage_plus_creative app_highlights audio " +
  "auto_promotion_tag biz_ai carousel_to_video catalog_feed_tag creative_stickers " +
  "customize_product_recommendation cv_transformation description_automation dha_optimization " +
  "dynamic_cta_text dynamic_partner_content enable_ncs_testimonials enhance_cta fb_feed_tag " +
  "fb_reels_tag fb_story_tag feed_caption_optimization generate_cta hide_price hyperlink_formatting " +
  "ig_feed_tag ig_glados_feed ig_reels_tag ig_stream_tag image_animation image_auto_crop " +
  "image_background_gen image_banner image_brightness_and_contrast image_end_card image_enhancement " +
  "image_templates image_text_translation image_touchups image_uncrop inline_comment " +
  "local_store_extension media_liquidity_animated_image media_order media_type_automation " +
  "multi_creative_post_carousel multi_photo_to_video music_generation pac_genai_recomposition " +
  "pac_recomposition pac_relaxation product_browsing product_extensions product_metadata_automation " +
  "product_tags profile_card profile_extension replace_media_text reveal_details_over_time " +
  "show_destination_blurbs show_summary site_extensions standard_enhancements_catalog " +
  "text_extraction_for_headline text_extraction_for_tap_target text_formatting_optimization " +
  "text_generation text_optimizations text_overlay_translation text_translation translate_voiceover " +
  "video_auto_crop video_filtering video_highlight video_highlights video_to_image video_uncrop " +
  "video_uncrop_9x16_to_9x18 video_voiceover wa_mm_image_filtering wa_mm_text_truncation_length"
).split(" ");

function videoFeaturesSpec() {
  const cfs = {};
  for (const k of VIDEO_FEATURES_OFF) cfs[k] = { enroll_status: "OPT_OUT" };
  for (const k of VIDEO_FEATURES_ON) cfs[k] = { enroll_status: "OPT_IN" };
  return { creative_features_spec: cfs };
}

// Optional site links for video ads: [title, url, image hash] rows. Empty = none.
const VIDEO_SITE_LINKS = [
].map(([site_link_title, site_link_url, site_link_image_hash]) => ({ site_link_title, site_link_url, site_link_image_hash }));

function videoSizeKeys(pkg) {
  const keys = pkg.videoKeys && typeof pkg.videoKeys === "object" ? pkg.videoKeys : {};
  return VIDEO_SIZES.filter((k) => keys[k]);
}

// Upload by URL — Meta downloads the file and returns the video id at once;
// processing continues on Meta's side (poll videoStatus).
async function uploadVideo(url, name) {
  const out = await graphPost(`${accountId()}/advideos`, { file_url: url, name });
  if (!out.id) throw new Error("no video id returned from /advideos");
  return out.id;
}

async function videoStatus(id) {
  const b = await graphGet(`${id}?fields=status,length,thumbnails{uri,is_preferred}`);
  const st = b.status || {};
  const thumbs = (b.thumbnails && b.thumbnails.data) || [];
  const thumb = thumbs.find((t) => t.is_preferred) || thumbs[0] || null;
  const phaseErrors = ["uploading_phase", "processing_phase", "publishing_phase"]
    .flatMap((p) => (st[p] && st[p].errors) || [])
    .map((e) => e.message || JSON.stringify(e));
  return {
    id,
    state: st.video_status || "unknown", // ready | processing | error
    progress: st.processing_progress ?? null,
    length: b.length ?? null,
    thumbnailUrl: thumb ? thumb.uri : null,
    errors: phaseErrors,
  };
}

// Send every staged size to Meta that isn't there yet; return the full
// { size: {id, state, progress, thumbnailUrl} } map for the launch package.
async function prepareVideos(pkg,save=async()=>{}) {
  const sizes = videoSizeKeys(pkg);
  if (!sizes.length) throw new Error("launch has no videoKeys");
  const out = {};
  for (const k of sizes) {
    const old = pkg.metaVideos?.[k];
    if (old?.key===pkg.videoKeys[k] && old.id && old.state!=="error") out[k]=old;
    else {
      if (!live()) throw new Error("Video upload locked");
      out[k] = { key:pkg.videoKeys[k], id:await storage.shared(pkg.videoKeys[k],url => uploadVideo(url, `${pkg.name} ${k}`)) };
      await save({...pkg.metaVideos,...out});
    }
    out[k] = { ...out[k], ...(await videoStatus(out[k].id)) };
  }
  return out;
}

// Placement rules from the hand-built ads, intersected with what the ad set actually
// targets (a rule naming a platform the ad set never serves is noise at best). The
// first available of square → vertical → horizontal becomes the catch-all rule.
async function videoPlacementRules(adSetId, sizes) {
  const t = (await graphGet(`${adSetId}?fields=targeting`)).targeting || {};
  const automatic = !(t.publisher_platforms && t.publisher_platforms.length);
  const fallback = sizes[0];
  const ages = { age_min: 13, age_max: 65 };
  const rules = [];
  for (const size of ["vertical", "horizontal"]) {
    if (!sizes.includes(size) || size === fallback) continue;
    const spec = { ...ages, publisher_platforms: [] };
    for (const [platform, positions] of Object.entries(VIDEO_PLACEMENTS[size])) {
      if (!automatic && !t.publisher_platforms.includes(platform)) continue;
      const field = PLATFORM_POSITION_FIELD[platform];
      const explicit = t[field];
      const keep = explicit && explicit.length ? positions.filter((p) => explicit.includes(p)) : positions;
      if (!keep.length) continue;
      spec.publisher_platforms.push(platform);
      spec[field] = keep;
    }
    // WhatsApp Status is vertical-only and has no positions list.
    if (size === "vertical" && (automatic || t.publisher_platforms.includes("whatsapp"))) {
      spec.publisher_platforms.push("whatsapp");
    }
    if (spec.publisher_platforms.length) rules.push({ size, spec });
  }
  rules.push({ size: fallback, spec: ages });
  return rules.map((r, i) => ({
    customization_spec: r.spec,
    video_label: { name: `video_${r.size}` },
    priority: i + 1,
  }));
}

function buildVideoCreativeSpec(pkg, ctx, videos, rules) {
  const cta = resolveCta(pkg.cta || "Sign up");
  const link = pkg.link;
  const sizes = Object.keys(videos);
  const base = {
    name: `${pkg.name} — creative`,
    url_tags: ctx.urlTags,
    degrees_of_freedom_spec: videoFeaturesSpec(),
    contextual_multi_ads: { enroll_status: "OPT_OUT" },
    creative_sourcing_spec: {
      site_links_spec: VIDEO_SITE_LINKS,
      destination_screenshot_spec: { enroll_status: "OPT_OUT" },
    },
  };
  const oss = { page_id: ctx.pageId, instagram_user_id: ctx.igActor || undefined };

  if (sizes.length === 1) {
    const v = videos[sizes[0]];
    return {
      ...base,
      object_story_spec: {
        ...oss,
        video_data: {
          video_id: v.id,
          image_url: v.thumbnailUrl || undefined,
          message: pkg.primaryText,
          title: pkg.headline || undefined,
          link_description: pkg.description || undefined,
          call_to_action: { type: cta, value: { link } },
        },
      },
    };
  }

  return {
    ...base,
    object_story_spec: oss,
    asset_feed_spec: {
      videos: sizes.map((k) => ({
        video_id: videos[k].id,
        thumbnail_url: videos[k].thumbnailUrl || undefined,
        adlabels: [{ name: `video_${k}` }],
      })),
      bodies: [{ text: pkg.primaryText }],
      titles: [{ text: pkg.headline || "" }],
      descriptions: [{ text: pkg.description || "" }],
      link_urls: [{ website_url: link, display_url: cleanHost(link) }],
      call_to_action_types: [cta],
      ad_formats: ["AUTOMATIC_FORMAT"],
      optimization_type: "PLACEMENT",
      asset_customization_rules: rules,
    },
  };
}

// Resolve the staged Meta videos for a push. Uploads anything prepareVideos missed
// and waits briefly for processing; a video still processing after that fails the
// push with a plain message rather than a raw Graph error.
async function readyVideos(pkg, isLive, save) {
  const sizes = videoSizeKeys(pkg);
  if (!sizes.length) throw new Error("No videos on this launch (videoKeys is empty).");
  if (!isLive) {
    return Object.fromEntries(sizes.map((k) => [k, { id: `<video_id:${k}>`, thumbnailUrl: `<thumbnail:${k}>` }]));
  }
  let videos = await prepareVideos(pkg,save);
  for (let i = 0; i < 9 && sizes.some((k) => videos[k].state !== "ready"); i++) {
    if (sizes.some((k) => videos[k].state === "error")) break;
    await new Promise((r) => setTimeout(r, 10000));
    for (const k of sizes) videos[k] = { ...videos[k], ...(await videoStatus(videos[k].id)) };
  }
  if (save) await save(videos);
  const bad = sizes.filter((k) => videos[k].state !== "ready");
  if (bad.length) {
    throw new Error(
      `Meta hasn't finished processing the ${bad.join(" + ")} video (${bad.map((k) => `${videos[k].state}${videos[k].errors.length ? ": " + videos[k].errors.join("; ") : ""}`).join(", ")}). Approve again in a minute.`
    );
  }
  return Object.fromEntries(sizes.map((k) => [k, videos[k]]));
}

async function createVideoAd(pkg, ctx) {
  const sizes = videoSizeKeys(pkg);
  if (ctx.isLive && !ctx.igActor && sizes.length > 1) {
    throw new Error("Multi-size video ads need an Instagram identity — set META_IG_ACTOR_ID.");
  }
  const videos = await readyVideos(pkg, ctx.isLive, ctx.saveVideos);
  const rules = sizes.length > 1 ? await videoPlacementRules(pkg.adSetId, sizes) : [];
  const creativeSpec = buildVideoCreativeSpec(pkg, ctx, videos, rules);
  const adPayloadFor = (creativeId) => ({
    name: pkg.name,
    adset_id: pkg.adSetId,
    creative: { creative_id: creativeId },
    status: LAUNCH_AD_STATUS,
  });
  const appliedRules = {
    cta: `${pkg.cta || "(none)"} -> ${resolveCta(pkg.cta || "Sign up")}`,
    igActor: ctx.igActor || "(not resolved)",
    utmTags: `${ctx.urlTags} (utm_campaign="${ctx.utm.slug}" from registry · ad set ${pkg.adSetId})`,
    displayLink: cleanHost(pkg.link),
    creativeMode: sizes.length > 1
      ? `video (asset_feed_spec, ${sizes.join(" + ")}, ${rules.length} placement rules)`
      : `video (single ${sizes[0]})`,
    adSetAdCount: ctx.adCount == null ? "unknown" : `${ctx.adCount}/50`,
    status: LAUNCH_AD_STATUS,
  };
  if (!ctx.isLive) {
    return { dryRun: true, payloads: { creative: creativeSpec, ad: adPayloadFor("<creative_id>") }, appliedRules };
  }
  const made = await createCreativeAndAd({ acct: ctx.acct, spec: creativeSpec, adSetId: pkg.adSetId, name: pkg.name, status: LAUNCH_AD_STATUS });
  return {
    dryRun: false,
    creativeId: made.creativeId,
    adId: made.adId,
    payloads: { creative: creativeSpec, ad: adPayloadFor(made.creativeId) },
    appliedRules: { ...appliedRules, transport: made.via },
  };
}

// Meta's own render of the creative — nothing is created, so it doubles as a check
// that the spec is valid before anyone approves it. Needs ready videos.
async function previewVideoAd(pkg, adFormat = "MOBILE_FEED_STANDARD") {
  const sizes = videoSizeKeys(pkg);
  const videos = pkg.metaVideos || {};
  const notReady = sizes.filter((k) => !videos[k] || videos[k].state !== "ready");
  if (notReady.length) return { ok: false, pending: true, error: `still processing: ${notReady.join(", ")}` };
  const pageId = await pageIdForAdSet(pkg.adSetId);
  const igActor = await igActorForAdSet(pkg.adSetId, pageId);
  const utm = utmTagsForAdSet(pkg.adSetId, pkg.name);
  const rules = sizes.length > 1 ? await videoPlacementRules(pkg.adSetId, sizes) : [];
  const spec = buildVideoCreativeSpec(pkg, { pageId, igActor, urlTags: utm.tags }, Object.fromEntries(sizes.map((k) => [k, videos[k]])), rules);
  try {
    const b = await graphGet(
      `${accountId()}/generatepreviews?ad_format=${adFormat}&creative=${encodeURIComponent(JSON.stringify(spec))}`
    );
    return { ok: true, html: (b.data && b.data[0] && b.data[0].body) || null, adFormat };
  } catch (e) {
    return { ok: false, error: e.message, detail: e.meta || null };
  }
}

// --- Retag: fix the UTMs on a live ad ----------------------------------------
// A creative is immutable, so a new utm_campaign means a new creative swapped onto the
// same ad (same ad id, same delivery history; Meta re-reviews it). Only the
// utm_campaign VALUE changes, wherever it sits: url_tags (app-built ads), the
// destination link (hand-built ads keep UTMs there, plus hsa_* in url_tags, which stay
// untouched) and site links (often copied in from another ad set's ads). An ad with no
// utm_campaign anywhere gets the registry tags appended to its url_tags.
//
// A link baked into an existing post can't change, so a non-placement ad whose link
// moves is rebuilt from its object_story_spec — a new post, so its likes/comments
// don't carry over (the ad and its stats do).
function swapUtmCampaign(value, slugTo) {
  if (typeof value === "string") return value.replace(/(utm_campaign=)[^&\s"#]*/g, `$1${slugTo}`);
  if (Array.isArray(value)) return value.map((v) => swapUtmCampaign(v, slugTo));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swapUtmCampaign(v, slugTo)]));
  }
  return value;
}

async function retagAd(adId) {
  const raw = await adCreativeRaw(adId);
  const { adset_id: adSetId } = await graphGet(`${adId}?fields=adset_id`);
  await assertUtmRegistryCurrent(adSetId);
  const utm = utmTagsForAdSet(adSetId, raw.name);
  const found = [...JSON.stringify(raw.creative).matchAll(/utm_campaign=([^&\s"\\#]*)/g)].map((m) => m[1]);
  const before = [...new Set(found)];
  if (before.length === 1 && before[0] === utm.slug) return { adId, unchanged: true, utmCampaign: utm.slug };

  const fixed = swapUtmCampaign(raw.creative, utm.slug);
  if (!found.length) fixed.url_tags = [raw.creative.url_tags, utm.tags].filter(Boolean).join("&");
  const oss = raw.creative.object_story_spec || {};
  const linkMoved = JSON.stringify(oss) !== JSON.stringify(fixed.object_story_spec || {});
  if (!fixed.asset_feed_spec && linkMoved) {
    delete fixed.object_story_id;
    delete fixed.effective_object_story_id;
    const vd = fixed.object_story_spec && fixed.object_story_spec.video_data;
    if (vd && vd.image_hash) delete vd.image_url; // one thumbnail source; fbcdn URLs expire
  }
  const { spec, mode, dropped } = rebuildCreativeSpec(raw.name, fixed, fixed.url_tags);
  spec.name = raw.creative.name || `${raw.name} — creative`;
  const src = fixed;
  if (src.contextual_multi_ads) spec.contextual_multi_ads = src.contextual_multi_ads;
  if (src.creative_sourcing_spec) {
    const css = { ...src.creative_sourcing_spec };
    if (css.site_links_spec) {
      css.site_links_spec = css.site_links_spec.map(({ site_link_title, site_link_url, site_link_image_hash }) => ({ site_link_title, site_link_url, site_link_image_hash }));
    }
    spec.creative_sourcing_spec = css;
  }
  if (!live()) return { adId, dryRun: true, before, after: utm.slug, mode, dropped, spec };
  const creative = await graphPost(`${accountId()}/adcreatives`, spec);
  await graphPost(adId, { creative: { creative_id: creative.id } });
  return { adId, before, after: utm.slug, oldCreativeId: raw.creative.id, newCreativeId: creative.id, mode, dropped };
}

// --- Clone: duplicate a winning ad set --------------------------------------
// The "duplicate a winner" motion at the AD-SET grain (what marketers often
// call a "campaign"). Uses Meta's /copies edge — the API equivalent of the Duplicate
// button:
//   1) copy the source ad set SHALLOW (no ads) into a campaign → the new ad set
//      inherits objective, optimization goal, placements, schedule, conversion
//      event, and every guardrail from the proven source
//   2) PATCH it: rename, swap custom_audiences to the chosen include set (a union
//      when several are picked), set excluded_custom_audiences (the account's standing
//      exclusion audiences by default), force Advantage+ audience expansion OFF, optional spend cap
//   3) copy ONLY the checked ads in (never deep-copy-then-delete — the tool never
//      deletes, per the ruleset)
// A clone ALWAYS lands PAUSED regardless of LAUNCH_AD_STATUS: a duplicated ad set
// is a bigger commitment than one creative and must be inspected before it spends.
function spendPatch(pkg) {
  const p = {};
  for (const [field,key] of [["dailySpendCap","daily_spend_cap"],["dailyMinSpend","daily_min_spend_target"]]) {
    if (pkg[field]==null) continue;
    if (!["string","number"].includes(typeof pkg[field]) || !/^\d+(\.\d+)?$/.test(String(pkg[field])))
      throw Error("Enter a positive amount in the account currency");
    const amount=Number(pkg[field])*minorUnit(pkg.currency);
    if (!Number.isSafeInteger(Math.round(amount)) || Math.round(amount)<=0 || Math.abs(amount-Math.round(amount))>1e-6)
      throw Error("Enter a positive amount in the account currency");
    p[key]=Math.round(amount);
  }
  return p;
}

// A live ad set can HOLD a placement list that Meta's current validator refuses
// to WRITE: a position whose required companion position is missing. E.g. an
// ad set can carry `instagram_positions: [… "explore_home"]` with no "explore",
// and every write touching that list
// fails subcode 2490392 "You Must Also Select Instagram Explore". Grandfathered
// state: it keeps delivering, but it can't be re-written, and Meta re-validates
// placements when it CREATES A COPY — so the /copies call itself fails, not just
// a later PATCH. A clone therefore can't dodge this by fixing only the copy; the
// source list has to become writable first (see the pre-flight in
// duplicateAdSet). We add the missing companion, exactly as Ads Manager does
// when you tick the child placement, and report every change we make.
const POSITION_REQUIRES = {
  instagram_positions: { explore_home: ["explore"] },
  facebook_positions: { facebook_reels_overlay: ["facebook_reels"] },
};

function normalizePositionsForWrite(targeting) {
  const out = { ...targeting };
  const added = [];
  for (const [field, deps] of Object.entries(POSITION_REQUIRES)) {
    const list = out[field];
    if (!Array.isArray(list) || !list.length) continue; // absent = automatic placements, leave alone
    const next = [...list];
    for (const [pos, requires] of Object.entries(deps)) {
      if (!next.includes(pos)) continue;
      for (const req of requires) {
        if (next.includes(req)) continue;
        next.push(req);
        added.push(`${field.replace("_positions", "")}: +${req} (required by ${pos})`);
      }
    }
    if (next.length !== list.length) out[field] = next;
  }
  return { targeting: out, added };
}

// Copy N ads into an ad set, one at a time, each landing PAUSED. Every failure is
// captured WITH Meta's full error detail (code/subcode/user-facing title) and
// logged to stdout — a clone that copies 1 of 16 ads used to leave no trace of why
// the other 15 were refused: the detail lived only in the HTTP response, so a
// browser refresh lost it. Transient errors (rate limits, "please retry") get a
// few backed-off attempts before being recorded as failures.
const TRANSIENT_CODES = new Set([1, 2, 4, 17, 341, 80000, 80004]);

// --- Legacy creative rescue ---------------------------------------------------
// Ads built in Ads Manager carry creative fields Meta has since deprecated, and
// /copies RE-CREATES the creative, so the copy is refused even though the source
// keeps running untouched. Seen on most ads in one clone:
//   3858504 — `degrees_of_freedom_spec.creative_features_spec.standard_enhancements`
//             ("set individual features instead"). Present on nearly every ad in
//             the account, OPT_IN or OPT_OUT alike.
//   2490085 — an `image_crops` entry keyed `191x100` (retired in favour of 100x100).
// Pinning an older Graph version does NOT help — tried v20.0 and v19.0, both
// refused identically. So the only way through is to re-create the creative
// without the retired fields and attach it to a new ad.
const LEGACY_CREATIVE_SUBCODES = new Set([3858504, 2490085]);
const DEPRECATED_CROP_KEYS = new Set(["191x100"]);

// Drop retired crop keys. We DON'T remap 191x100 → 100x100: the stored
// coordinates describe a 1.91:1 window, so reusing them as a square would crop
// the wrong region. Removing the key lets Meta auto-crop that placement, which
// is a visual delta on horizontal placements only — reported, not hidden.
function sanitizeCrops(crops) {
  if (!crops || typeof crops !== "object") return { crops, dropped: [] };
  const out = {};
  const dropped = [];
  for (const [k, v] of Object.entries(crops)) {
    if (DEPRECATED_CROP_KEYS.has(k)) dropped.push(k);
    else out[k] = v;
  }
  return { crops: Object.keys(out).length ? out : undefined, dropped };
}

// Strip only `standard_enhancements`; every other opt-in/opt-out is preserved
// verbatim so the clone keeps the source's enhancement choices.
function sanitizeDegreesOfFreedom(dof) {
  if (!dof || !dof.creative_features_spec) return { dof, dropped: [] };
  const cfs = { ...dof.creative_features_spec };
  const dropped = [];
  if ("standard_enhancements" in cfs) {
    delete cfs.standard_enhancements;
    dropped.push("standard_enhancements");
  }
  const next = Object.keys(cfs).length ? { ...dof, creative_features_spec: cfs } : undefined;
  return { dof: next, dropped };
}

function sanitizeAssetFeedSpec(afs) {
  if (!afs) return { afs, dropped: [] };
  const dropped = [];
  const images = (afs.images || []).map((img) => {
    const { crops, dropped: d } = sanitizeCrops(img.crops || img.image_crops);
    d.forEach((k) => dropped.push(`images[${img.hash}].crops.${k}`));
    const next = { ...img };
    delete next.crops;
    delete next.image_crops;
    if (crops) next.crops = crops;
    return next;
  });
  return { afs: { ...afs, ...(afs.images ? { images } : {}) }, dropped };
}

function sanitizeObjectStorySpec(oss) {
  if (!oss) return { oss, dropped: [] };
  const dropped = [];
  const next = { ...oss };
  for (const key of ["link_data", "video_data"]) {
    if (!next[key]) continue;
    const { crops, dropped: d } = sanitizeCrops(next[key].image_crops);
    d.forEach((k) => dropped.push(`${key}.image_crops.${k}`));
    next[key] = { ...next[key] };
    delete next[key].image_crops;
    if (crops) next[key].image_crops = crops;
  }
  return { oss: next, dropped };
}

// Build a creative payload Meta will accept from a legacy one.
//   - asset_feed_spec ads (multi-size placement customization) are rebuilt field
//     for field, since the customization rules live in the creative.
//   - everything else reuses the SOURCE POST via object_story_id, which is both
//     the most faithful copy possible and keeps the post's existing social proof.
function rebuildCreativeSpec(adName, creative, urlTags) {
  const dropped = [];
  const { dof, dropped: dofDropped } = sanitizeDegreesOfFreedom(creative.degrees_of_freedom_spec);
  dropped.push(...dofDropped.map((d) => `degrees_of_freedom_spec.creative_features_spec.${d}`));
  const base = {
    name: `${creative.name || adName} (clone)`,
    // NOT the source creative's url_tags. A clone lands in a DIFFERENT ad set, so
    // carrying them forward is exactly what dragged one ad set's utm_campaign into
    // another's. Re-resolved from the registry for the DESTINATION ad set.
    ...(urlTags ? { url_tags: urlTags } : {}),
    ...(dof ? { degrees_of_freedom_spec: dof } : {}),
  };
  if (creative.asset_feed_spec) {
    const { afs, dropped: afsDropped } = sanitizeAssetFeedSpec(creative.asset_feed_spec);
    const { oss, dropped: ossDropped } = sanitizeObjectStorySpec(creative.object_story_spec);
    dropped.push(...afsDropped.map((d) => `asset_feed_spec.${d}`), ...ossDropped);
    return { spec: { ...base, object_story_spec: oss, asset_feed_spec: afs }, mode: "rebuilt_asset_feed", dropped };
  }
  const storyId = creative.object_story_id || creative.effective_object_story_id;
  if (storyId) {
    return { spec: { ...base, object_story_id: storyId }, mode: "existing_post", dropped };
  }
  const { oss, dropped: ossDropped } = sanitizeObjectStorySpec(creative.object_story_spec);
  dropped.push(...ossDropped);
  return { spec: { ...base, object_story_spec: oss }, mode: "rebuilt_story_spec", dropped };
}

// Did the rebuild actually reproduce the source? Compares the fields that decide
// what a viewer sees. Any mismatch is reported on the result — a rebuilt ad that
// silently differs from the proven original would be worse than a failed copy.
function diffCreatives(src, made) {
  const shape = (c) => {
    const afs = c.asset_feed_spec || {};
    const oss = c.object_story_spec || {};
    const vd = oss.video_data || {};
    const ld = oss.link_data || {};
    return {
      images: [...new Set((afs.images || []).map((i) => i.hash).concat(ld.image_hash || vd.image_hash || []))].sort(),
      videos: [...new Set((afs.videos || []).map((v) => v.video_id).concat(c.video_id || vd.video_id || []))].sort(),
      titles: (afs.titles || [{ text: ld.name || vd.title }]).map((t) => t.text).filter(Boolean).sort(),
      bodies: (afs.bodies || [{ text: ld.message || vd.message }]).map((b) => b.text).filter(Boolean).sort(),
      links: (afs.link_urls || [{ website_url: ld.link }]).map((l) => l.website_url || l.url).filter(Boolean).sort(),
      rules: (afs.asset_customization_rules || []).length,
      storyId: c.object_story_id || c.effective_object_story_id || null,
    };
  };
  const a = shape(src);
  const b = shape(made);
  const diffs = [];
  for (const k of ["images", "videos", "titles", "bodies", "links", "rules"]) {
    const av = JSON.stringify(a[k]);
    const bv = JSON.stringify(b[k]);
    // An existing-post clone reports its assets through the post, so empty-vs-set
    // is expected there; only flag a mismatch when both sides describe assets.
    if (av !== bv && !(b.storyId && bv === JSON.stringify(Array.isArray(a[k]) ? [] : 0))) {
      diffs.push(`${k}: source=${av} clone=${bv}`);
    }
  }
  return diffs;
}

// Re-create one legacy ad in the destination ad set: sanitize → new creative →
// new PAUSED ad → read back and diff. Returns the new ad id plus what changed.
async function copyAdViaRebuild(sourceAdId, destAdSetId, { version } = {}) {
  const src = await adCreativeRaw(sourceAdId);
  const creative = src.creative || {};
  if (!creative.id) throw new Error(`ad ${sourceAdId} has no readable creative`);
  // Re-tag for the DESTINATION ad set — a clone must never inherit the source ad
  // set's utm_campaign. An unregistered destination is a hard fail, raised here
  // before any write happens.
  const destUtm = utmTagsForAdSet(destAdSetId, src.name);
  const { spec, mode, dropped } = rebuildCreativeSpec(src.name, creative, destUtm.tags);
  const acct = accountId();
  const created = await createCreativeAndAd({ acct, spec, adSetId: destAdSetId, name: src.name, status: "PAUSED", version });
  const made = { id: created.creativeId };
  const ad = { id: created.adId };
  let diffs = [];
  const notes = [];
  try {
    const back = await graphGet(
      `${made.id}?fields=id,object_story_id,object_story_spec,asset_feed_spec,video_id`
    );
    diffs = diffCreatives(creative, back);
    // Meta re-mints video asset ids when it re-creates a creative. Different ids
    // are NOT a content difference — check durations before calling it a diff.
    const videoDiff = diffs.find((d) => d.startsWith("videos:"));
    if (videoDiff) {
      const ids = (c) => [
        ...new Set(((c.asset_feed_spec || {}).videos || []).map((v) => v.video_id)
          .concat(c.video_id || ((c.object_story_spec || {}).video_data || {}).video_id || [])),
      ].filter(Boolean);
      const cmp = await videosMatch(ids(creative), ids(back));
      if (cmp.match) {
        diffs = diffs.filter((d) => d !== videoDiff);
        notes.push(`videos re-minted by Meta with identical durations (${cmp.reason})`);
      } else {
        diffs = diffs.map((d) => (d === videoDiff ? `${videoDiff} — durations DIFFER: ${cmp.reason}` : d));
      }
    }
  } catch (e) {
    diffs = [`verification read failed: ${e.message}`];
  }
  return { adId: ad.id, creativeId: made.id, mode, droppedFields: dropped, diffs, notes };
}

function metaErrInfo(e) {
  const m = e.meta || { code: Number(e.code), error_subcode: e.subcode };
  return {
    error: e.message,
    code: m.code ?? null,
    subcode: m.error_subcode ?? null,
    userTitle: m.error_user_title || null,
    userMsg: m.error_user_msg || null,
    transient: !!m.is_transient || TRANSIENT_CODES.has(m.code),
  };
}

async function copyAdsIntoAdSet(adIds, destAdSetId, { attempts = 3, version, rescueLegacy = true } = {}) {
  const copies = [];
  const adErrors = [];
  const rebuilt = [];
  for (const id of adIds) {
    let last = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const r = await writes.track({targetId:String(id)},()=>graphPost(`${id}/copies`, { adset_id: destAdSetId, status_option: "PAUSED" }, { version }));
        const cid = r.copied_ad_id || r.id || (Array.isArray(r.ad_object_ids) && r.ad_object_ids[0]);
        if (cid) copies.push({sourceAdId:id,adId:cid});
        last = null;
        break;
      } catch (e) {
        last = e;
        const info = metaErrInfo(e);
        console.error(
          `[clone] ad ${id} → ${destAdSetId} attempt ${attempt}/${attempts} failed:`,
          JSON.stringify(info)
        );
        if (e.sent !== false || !info.transient || attempt === attempts) break;
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
    // Meta refused to re-create a deprecated creative field: rebuild it clean
    // rather than leaving the ad behind. Any other error is a real failure.
    if (last?.sent === false && rescueLegacy && (LEGACY_CREATIVE_SUBCODES.has(metaErrInfo(last).subcode) || /deprecated creative|creative field.*no longer supported/i.test(last.message))) {
      try {
        const r = await writes.track({targetId:String(id)},()=>copyAdViaRebuild(id, destAdSetId, { version }));
        copies.push({sourceAdId:id,adId:r.adId});
        rebuilt.push({ sourceAdId: id, ...r, because: metaErrInfo(last).userTitle });
        console.error(`[clone] ad ${id} rescued via ${r.mode}: new ad ${r.adId}, dropped ${JSON.stringify(r.droppedFields)}, diffs ${JSON.stringify(r.diffs)}`);
        last = null;
      } catch (e2) {
        console.error(`[clone] ad ${id} rebuild also failed:`, JSON.stringify(metaErrInfo(e2)));
        last = e2;
      }
    }
    if (last) adErrors.push({ unknown:last.sent===null, sourceAdId: id, ...metaErrInfo(last) });
    if (last?.sent===null) break;
  }
  if (adErrors.length) {
    console.error(`[clone] ${adErrors.length}/${adIds.length} ad copies failed into ${destAdSetId}`);
  }
  return { copies,createdAdIds:copies.map(c=>c.adId), adErrors, rebuilt: rebuilt.length ? rebuilt : undefined };
}

function setupPatch(pkg) {
  const {targeting}=normalizePositionsForWrite(pkg.sourceTargeting);
  return {
    name:pkg.newName, status:"PAUSED", ...spendPatch(pkg),
    targeting:{
      ...targeting,
      custom_audiences:pkg.includeAudiences.map(a=>({id:a.id})),
      excluded_custom_audiences:(pkg.excludeAudiences || []).map(a=>({id:a.id})),
      targeting_automation:{...targeting.targeting_automation,advantage_audience:0},
    },
  };
}

async function checkCopiedSet(launch,id) {
  const p=launch.package;
  if (!require("./guards").isMetaId(id) || (typeof id==="number" && !Number.isSafeInteger(id)))
    throw Error("Enter the exact copied ad set id");
  if (BigInt(id)===BigInt(p.sourceAdSetId)) throw Error("That is the source ad set. Enter the copy's id.");
  let set;
  try {
    // Ads also have campaign_id, created_time and account_id. Only ad sets have targeting.
    set=await graphGet(id+"?fields=campaign_id,created_time,account_id,targeting");
  } catch {
    throw Error("Could not read the copy from Meta. Check the ad set id and access.");
  }
  if (!set?.campaign_id || !set.targeting || typeof set.targeting!=="object" || set.adset_id)
    throw Error("Meta did not confirm that this id belongs to an ad set");
  if (p.account!==accountId() || "act_"+set.account_id!==p.account)
    throw Error("The ad set must belong to the selected account used for this launch");
  if (p.targetCampaignId && String(set.campaign_id)!==String(p.targetCampaignId))
    throw Error("The ad set is outside the destination campaign");
  const created=Date.parse(set.created_time);
  if (!Number.isFinite(created)) throw Error("Meta did not return a valid creation time for this ad set");
  if (created<new Date(launch.created_at).getTime()-60000) throw Error("The ad set is older than this launch");
}

async function setupAdSet(id,patch) {
  if (!patch || !id) throw Error("Missing ad set or approved setup");
  return writes.track({targetId:"setup"},()=>graphPost(String(id),patch));
}

async function duplicateAdSet(pkg, opts = {}) {
  // Preview the approved setup. During delivery the caller saves the copy id
  // before applying this patch or sending any ads.
  const isLive = live() && !opts.forceDryRun;
  const sourceId = pkg.sourceAdSetId;
  if (!sourceId) throw new Error("clone needs a sourceAdSetId");
  const include = (pkg.includeAudiences || []).filter((a) => a && a.id);
  const exclude = (pkg.excludeAudiences || []).filter((a) => a && a.id);
  if (!include.length) throw new Error("clone needs at least one include audience");
  if (!pkg.newName) throw new Error("clone needs a newName for the ad set");
  const adIds = (pkg.adIds || []).filter(Boolean);

  // Build the swapped targeting off the source's real targeting so geo, placements,
  // age/gender, locales, etc. carry over unchanged and only the audiences swap.
  const rawSrcTargeting = pkg.sourceTargeting || await rawTargeting(sourceId);
  if (isLive && pkg.sourceTargeting && !require("node:util").isDeepStrictEqual(rawSrcTargeting,await rawTargeting(sourceId)))
    throw Error("Source targeting changed. Stage the clone again.");
  // Placement lists Meta hands back can be invalid to write back verbatim — patch
  // in any missing companion positions before we PATCH (see normalizePositionsForWrite).
  const { targeting: srcTargeting, added: placementFixes } = normalizePositionsForWrite(rawSrcTargeting);
  // PRE-FLIGHT: make the SOURCE's placement list writable before copying, or
  // /copies is rejected before anything exists (subcode 2490392).
  // Placements only — the source keeps its own audiences, budget, automation.
  // One-way: Meta won't accept the pre-fix list back, so this is a real (tiny)
  // widening of a live ad set's delivery and is surfaced in the clone preview.
  const sourcePatchBody = placementFixes.length ? { targeting: srcTargeting } : null;

  const copyBody = { deep_copy: false, status_option: "PAUSED" };
  if (pkg.targetCampaignId) copyBody.campaign_id = pkg.targetCampaignId;
  const patchBody = pkg.setupPatch;
  if (!patchBody) throw Error("Missing approved setup");

  const appliedRules = {
    op: "clone_adset",
    source: pkg.sourceAdSetName || sourceId,
    targetCampaign: pkg.targetCampaignName || (pkg.targetCampaignId ? pkg.targetCampaignId : "(same as source)"),
    newName: pkg.newName,
    include: include.map((a) => a.name || a.id),
    exclude: exclude.length ? exclude.map((a) => a.name || a.id) : ["(none)"],
    budget: pkg.dailySpendCap
      ? `${pkg.currency} ${pkg.dailySpendCap}/day spend cap`
      : pkg.dailyMinSpend
        ? `${pkg.currency} ${pkg.dailyMinSpend}/day min`
        : "campaign budget (CBO) — inherited",
    adsToCopy: adIds.length,
    advantageAudience: "OFF (forced)",
    status: "PAUSED (always, for a clone)",
    placements: placementFixes.length
      ? `inherited; SOURCE ad set patched first (one-way) → ${placementFixes.join("; ")}`
      : "inherited from source (unchanged)",
  };

  const payloads = {
    ...(sourcePatchBody ? { patchSourcePlacements: { edge: `${sourceId}`, body: sourcePatchBody } } : {}),
    copyAdSet: { edge: `${sourceId}/copies`, body: copyBody },
    patchAdSet: { edge: "<new_adset_id>", body: patchBody },
    copyAds: adIds.map((id) => ({ edge: `${id}/copies`, body: { adset_id: "<new_adset_id>", status_option: "PAUSED" } })),
  };

  if (!isLive) {
    return { dryRun: true, plan: appliedRules, payloads, appliedRules };
  }

  // 0) pre-flight: make the source's placement list writable (else step 1 fails)
  if (sourcePatchBody) {
    try {
      await graphPost(`${sourceId}`, sourcePatchBody);
    } catch (e) {
      e.message = `source placement pre-flight failed on ${sourceId} (${placementFixes.join("; ")}): ${e.message} — nothing was copied`;
      throw e;
    }
  }

  // 1) shallow copy the ad set (structure + settings, no ads)
  const copied = await graphPost(`${sourceId}/copies`, copyBody);
  const newAdSetId =
    copied.copied_adset_id || copied.copied_ad_set_id || copied.id ||
    (Array.isArray(copied.ad_object_ids) && copied.ad_object_ids[0]);
  if (!newAdSetId) throw new Error(`ad set copy returned no id: ${JSON.stringify(copied)}`);

  return {
    dryRun:false, adId:newAdSetId, adSetId:newAdSetId, plan:appliedRules,
    payloads:{...payloads,patchAdSet:{edge:newAdSetId,body:patchBody}},
    appliedRules:{...appliedRules,newAdSetId},
  };
}

// Finish a clone that landed the ad set but not all of its ads. Re-copies only
// the package ads that AREN'T already in the destination (matched on the source
// ad's name, since Meta appends " - Copy" to copies) so it's safe to run twice.
async function copyMissingAds(adIds, destAdSetId, { version, limit, heldIds=[] } = {}) {
  const [dest, sources] = await Promise.all([
    listAdsInAdSet(destAdSetId,true),
    Promise.all(adIds.map((id) => adCreativeShape(id).catch(() => ({ adId: id, name: null })))),
  ]);
  const used = new Set(heldIds.map(String));
  const already = [];
  const todo = [];
  for (const s of sources) {
    const base = String(s.name || "").trim();
    const match = base && dest.find(a=>a.id && !used.has(String(a.id)) &&
      String(a.name || "").replace(/\s+-\s+Copy(\s+\d+)?$/i, "").trim()===base);
    if (match) {
      used.add(String(match.id));
      already.push({sourceAdId:s.adId,adId:match.id,name:s.name});
    } else todo.push(s.adId);
  }
  // `limit` exists to prove a repair on one ad before committing the whole batch.
  const batch = limit ? todo.slice(0, Number(limit)) : todo;
  if (!live()) return { dryRun: true, destAdSetId, wouldCopy: batch, alreadyPresent: already };
  const { copies, createdAdIds, adErrors, rebuilt } = await copyAdsIntoAdSet(batch, destAdSetId, { version });
  return {
    dryRun: false,
    destAdSetId,
    apiVersion: version || GRAPH_VERSION,
    rebuilt,
    attempted: batch.length,
    remaining: todo.length - batch.length,
    alreadyPresent: already.map((a) => a.name),
    copies:[...already,...copies],
    createdAdIds,
    adErrors: adErrors.length ? adErrors : undefined,
  };
}

// --- Manage a launched ad -----------------------------------------------------
// In-place status change (pause/resume). Ad status IS mutable on Meta (unlike the
// creative text). Guarded by ACTUATOR_LIVE; dry-run returns the intended payload.
async function setAdStatus(adId, status, scope = "manual") {
  const s = String(status).toUpperCase() === "ACTIVE" ? "ACTIVE" : "PAUSED";
  if (!writes.live(scope)) return { dryRun: true, adId, wouldSet: s, payload:{status:s} };
  await graphPost(`${adId}`, { status: s }, { scope });
  return { dryRun: false, adId, status: s };
}

// Archive a PAUSED ad to free a slot under Meta's 50-ads-per-ad-set cap (archived
// ads don't count; their stats stay in reporting). Ruleset A16: freeing slots is
// a human call — this only runs on ad ids a person approved, and refuses anything
// that isn't already PAUSED so a live ad can never be archived by mistake.
async function archivePausedAd(adId) {
  const a = await graphGet(`${adId}?fields=name,status,adset_id`);
  if (String(a.status).toUpperCase() !== "PAUSED") {
    throw new Error(`ad ${adId} (${a.name}) is ${a.status}, not PAUSED — refusing to archive`);
  }
  if (!live()) return { dryRun: true, adId, name: a.name, adSetId: a.adset_id, wouldSet: "ARCHIVED" };
  await graphPost(`${adId}`, { status: "ARCHIVED" });
  return { dryRun: false, adId, name: a.name, adSetId: a.adset_id, status: "ARCHIVED" };
}

// Live status of a launched ad (for the "Launched ads" table).
async function adStatus(adId) {
  try {
    const a = await graphGet(`${adId}?fields=name,status,effective_status`);
    return { id: adId, name: a.name || null, status: a.status || null, effectiveStatus: a.effective_status || null };
  } catch (e) {
    return { id: adId, error: e.message };
  }
}

// Deep link to the ad in Ads Manager.
function adsManagerLink(adId) {
  const acct = (accountId() || "").replace(/^act_/, "");
  return `https://adsmanager.facebook.com/adsmanager/manage/ads?act=${acct}&selected_ad_ids=${adId}`;
}


module.exports = {
  transport,
  graphGet,
  verify,
  configured,
  accountId,
  setAdStatus,
  archivePausedAd,
  adStatus,
  adsManagerLink,
  listAdSets,
  listCampaigns,
  listAdSetsInCampaign,
  listAdsInCampaign,
  listAdsInAdSet,
  listCustomAudiences,
  listSavedAudiences,
  duplicateAdSet, setupPatch, checkCopiedSet, setupAdSet, copyAdsIntoAdSet,
  pagesInfo,
  instagramInfo,
  placementPlan,
  diagnoseAdCopy,
  adCreativeRaw,
  videosInfo,
  videosMatch,
  copyMissingAds,
  adSetContext,
  live,
  resolveCta,
  createAd,
  prepareVideos,
  previewVideoAd,
  retagAd,
  uploadImageHash,
  createCreativeAndAd,
  buildCreativeSpec,
  // Exported so the retrofit/audit tooling can resolve the expected tags for an
  // ad set without going through a launch.
  minorUnit,rawTargeting,spendPatch,utmTagsForAdSet,
  utmRegistryEntry,
  LAUNCH_AD_STATUS,
};
