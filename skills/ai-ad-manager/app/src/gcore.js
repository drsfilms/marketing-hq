"use strict";

// Core-campaign automations for Google Ads.
//
// Covers the account's big, established campaigns (PMax, non-brand Search,
// competitors, brand, Demand Gen video, …: the `campaigns` map in the config) —
// Settings under Core automation.
//
// Three outputs, one daily cloud job (src/job_gcore.js):
//   1. ALERTS (read-only)       expensive clicks, non-Search spend in a Search
//                               campaign, settings changes, conversions gone
//                               quiet, spend spikes, disapproved ads, broken
//                               landing pages.
//   2. NEGATIVE PROPOSALS       wasted search terms, queued as `pending`. Nothing
//                               is written to Google until a person approves —
//                               the daily digest carries a one-click link.
//   3. WEEKLY RECOMMENDATIONS   Mondays. Recommend-only, never applied.
//
// Why these rules: established accounts commonly go weeks without new negatives
// while broad match / AI Max matches tens of thousands of distinct terms, and a
// Display or Search Partners leak in a Search campaign can run for months — a
// daily non-Search-spend alert catches it on day 1.
//
// Auto pauses and bid limits are deliberately left out: they were judged not
// useful. Don't add them back without asking the account owner.

const crypto = require("crypto");
const store = require("./config_store");
const sync = require("./sync");
function config() {
  const c = structuredClone(store.get("core_automation"));
  const agent = store.clientConfig();
  // One competitor/brand list for the whole account — the Testers agent's.
  c.competitorNames = (agent.promotion && agent.promotion.competitor_names) || [];
  c.brandTerms = (agent.promotion && agent.promotion.brand_terms) || [];
  c.campaignIds = Object.keys(c.campaigns).filter((id) => /^\d+$/.test(id) && c.campaigns[id].enabled!==false);
  return c;
}

// --- small helpers -------------------------------------------------------------
const idList = ids => ids;
const num = (v) => Number(v) || 0;
const r0 = (n) => Math.round(num(n));

// Bind every value, including arrays of campaign ids.
async function q(parts,...args) {
  const sql = parts.reduce((s,p,i) => s + (i ? "$" + i : "") + p,"");
  return (await require("./db").pool.query(sql,args)).rows;
}
function dayET(offset = 0) {
  return sync.shift(sync.today(store.zone("google")), offset);
}

const norm = require("./words");
const words = (t) => norm(t).split(" ").filter(Boolean);
// Crude stemmer, only for "is this a close variant of our own keyword":
// booking/book → book, delivery/deliver → deliv.
const stem = (w) => { const b = w.replace(/(ations?|ings?|ers?|ed|es|s|e)$/, ""); return (b.length >= 3 ? b : w).slice(0, 5); };
const STOP = new Set(["for", "the", "a", "an", "of", "in", "on", "to", "and", "with", "my", "your", "vs"]);
const stems = (t) => words(t).filter((w) => !STOP.has(w)).map(stem);
const wordRe = w => new RegExp(`(^| )${w}( |$)`);

// Does an existing negative already block this term?
// EXACT: identical. PHRASE: the phrase appears in order as whole words.
// BROAD: every word of the negative appears somewhere in the term.
function covered(term, negs) {
  const t = norm(term);
  const tw = words(t);
  const padded = ` ${t} `;
  for (const n of negs) {
    const nt = norm(n.text);
    if (!nt) continue;
    if (n.match === "EXACT" && t === nt) return true;
    if (n.match === "PHRASE" && padded.includes(` ${nt} `)) return true;
    if (n.match === "BROAD" && words(nt).every((w) => tw.includes(w))) return true;
  }
  return false;
}

// Keyword text Google accepts for a negative: ≤ 80 chars, ≤ 10 words, and none
// of the characters it rejects in keyword text.
function validKeywordText(t) {
  return t.length > 0 && t.length <= 80 && words(t).length <= 10 && !/[!@%^()={};~`<>?\\|,]/.test(t);
}

// ===========================================================================
// Campaign metadata (current name / channel / bidding / geo mode)
// ===========================================================================
async function campaignMeta(c) {
  const rows = await q`SELECT id, name nm, status st, advertising_channel_type ch,id campaign_id,
    data->>'biddingStrategyType' bt,(data->>'targetCpa')::numeric*1e6 tcpa,data->>'targetRoas' troas,
    (data->>'cpcBidCeiling')::numeric*1e6 ceil,data->>'positiveGeoTargetType' pos
    FROM google.campaign_history WHERE id=ANY(${c.campaignIds}::text[])`;
  const bid = rows, geo = rows;
  const out = {};
  for (const id of c.campaignIds) {
    const r = rows.find((x) => String(x.id) === id) || {};
    const b = bid.find((x) => String(x.campaign_id) === id) || {};
    const g = geo.find((x) => String(x.campaign_id) === id) || {};
    out[id] = {
      id,
      label: c.campaigns[id].label,
      name: r.nm || c.campaigns[id].label,
      status: r.st || null,
      channel: r.ch || null,
      bidding: b.bt || null,
      tcpa: b.tcpa ? num(b.tcpa) / 1e6 : null,
      troas: b.troas || null,
      ceiling: b.ceil ? num(b.ceil) / 1e6 : null,
      geo: g.pos || null,
      ...c.campaigns[id],
    };
  }
  return out;
}

// ===========================================================================
// 1. ALERTS
// ===========================================================================

// Clicks that cost more than the threshold yesterday. Search-term-day grain, so
// "cpc" is that term's average for the day — a single $400 click shows as $400.
async function alertExpensiveClicks(c, meta) {
  const d1 = dayET(-1);
  const rows = await q`
    SELECT campaign_id, search_term, sum(cost_micros)/1e6 AS sp, sum(clicks) AS cl, sum(conversions) AS cv
    FROM google.search_term_stats
    WHERE campaign_id=ANY(${idList(c.campaignIds)}::text[]) AND date = ${d1} AND clicks > 0
    GROUP BY campaign_id, search_term
    HAVING sum(cost_micros)/1e6/sum(clicks) >= ${num(c.alerts.expensive_click_cpc)}
    ORDER BY sp DESC LIMIT 15`;
  return rows.map((r) => ({
    type: "expensive_click",
    severity: "warn",
    campaignId: String(r.campaign_id),
    campaign: meta[String(r.campaign_id)]?.label,
    text: `"${r.search_term}" cost ${usd(r.sp)} for ${r.cl} click${num(r.cl) === 1 ? "" : "s"} (${usd(num(r.sp) / num(r.cl))}/click)${num(r.cv) > 0 ? `, ${num(r.cv).toFixed(1)} conv` : ", 0 conv"}`,
    metrics: { term: r.search_term, spend: num(r.sp), clicks: num(r.cl), conv: num(r.cv), date: d1 },
  }));
}

// A Search campaign spending on anything but Google Search (a Display or Search
// Partners leak can burn budget for weeks before anyone notices).
async function alertNetworkLeak(c, meta) {
  const search = c.campaignIds.filter((id) => meta[id].channel === "SEARCH");
  if (!search.length) return [];
  const rows = await q`
    SELECT id, ad_network_type AS net, sum(cost_micros)/1e6 AS sp, sum(conversions) AS cv
    FROM google.campaign_stats
    WHERE id=ANY(${idList(search)}::text[]) AND date BETWEEN ${dayET(-3)} AND ${dayET(-1)} AND ad_network_type != 'SEARCH'
    GROUP BY id, net HAVING sum(cost_micros)/1e6 >= ${num(c.alerts.leak_min_spend_3d)} ORDER BY sp DESC`;
  return rows.map((r) => ({
    type: "network_leak",
    severity: "high",
    campaignId: String(r.id),
    campaign: meta[String(r.id)]?.label,
    text: `Search campaign spent ${usd(r.sp)} on ${netLabel(r.net)} in the last 3 days (${num(r.cv).toFixed(1)} conv). Check its network settings.`,
    metrics: { network: r.net, spend: num(r.sp), conv: num(r.cv) },
  }));
}
function netLabel(n) {
  return { CONTENT: "the Display Network", SEARCH_PARTNERS: "Search Partners", YOUTUBE: "YouTube", GMAIL: "Gmail" }[n] || n;
}

// Settings changes since the previous run (or the last 7 days on the first run).
async function alertChanges(c,meta,sinceIso) {
  const since = sinceIso || new Date(Date.now()-7*86400000).toISOString();
  const changes = await q`SELECT report,previous,current_value,changed_at FROM setting_changes
    JOIN ad_accounts USING(source,account) WHERE source='google' AND report IN ('campaigns','keywords')
    AND changed_at>${since} ORDER BY changed_at`;
  const out = [];
  const groups = {
    bidding: { type:"biddingStrategyType",tcpa:"targetCpa",troas:"targetRoas",ceiling:"cpcBidCeiling" },
    networks: { display:"targetContentNetwork",search_partners:"targetSearchNetwork",partner_network:"targetPartnerSearchNetwork" },
    campaign: { name:"name",status:"status",ai_max:"enableAiMax" },geo:{ geo_mode:"positiveGeoTargetType" },
    budget: { daily_budget:"budgetAmount" },
  };
  for (const {report,previous,current_value:next,changed_at:at} of changes) {
    const row = next || previous, id = report === "keywords" ? row.campaignId : row.id;
    if (!meta[id]) continue;
    const add = (text,metrics) => out.push({ type:"change",severity:"info",campaignId:id,campaign:meta[id].label,text,metrics:{at,...metrics} });
    if (report === "keywords") {
      if (previous?.status !== next?.status) add(`${row.negative ? "negative" : "keyword"} ${!next ? "removed" : !previous ? "added" : next.status}: ${row.text}`,{what:"keyword"});
      continue;
    }
    for (const [what,cols] of Object.entries(groups)) {
      const before = {}, after = {}, text = [];
      for (const [k,key] of Object.entries(cols)) {
        if (previous?.[key] === next?.[key]) continue;
        before[k] = previous?.[key]; after[k] = next?.[key];
        text.push(`${FIELD_LABEL[k]} ${fmtField(k,before[k])} → ${fmtField(k,after[k])}`);
      }
      if (text.length) add(text.join(", ")+" ("+fmtWhen(at)+")",{what,before,after});
    }
  }
  return out;
}
const FIELD_LABEL = {
  type: "bid strategy", tcpa: "target CPA", troas: "target ROAS", ceiling: "max CPC limit", daily_budget: "daily budget",
  display: "Display Network", search_partners: "Search Partners", partner_network: "Google partner network", search_network: "Search network",
  status: "status", name: "name", ai_max: "AI Max", geo_mode: "location targeting",
};
const BID_LABEL = {
  MAXIMIZE_CONVERSION_VALUE: "Max Conversion Value", MAXIMIZE_CONVERSIONS: "Max Conversions", MANUAL_CPC: "Manual CPC",
  TARGET_ROAS: "Target ROAS", TARGET_CPA: "Target CPA", TARGET_IMPRESSION_SHARE: "Target Impression Share", TARGET_SPEND: "Max Clicks",
};
const isEmptyVal = (v) => v === null || v === undefined || v === "" || Number(v) === 0;
function fmtField(f, v) {
  if (isEmptyVal(v) && ["tcpa", "troas", "ceiling"].includes(f)) return "none";
  if (f === "type") return BID_LABEL[v] || v;
  if (["tcpa", "ceiling", "daily_budget"].includes(f)) return usd(v);
  if (f === "troas") return `${Math.round(Number(v) * 100)}%`;
  if (f === "geo_mode") return { PRESENCE: "Presence", PRESENCE_OR_INTEREST: "Presence or interest" }[v] || v;
  return fmtVal(v);
}
function fmtWhen(ts) {
  return new Date(ts).toLocaleString("en-US", { timeZone: store.zone("google"), month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
const pick = (o, ks) => Object.fromEntries(ks.map((k) => [k, o[k]]));
function fmtVal(v) {
  if (v === null || v === undefined || v === "") return "—";
  if (v === true) return "on";
  if (v === false) return "off";
  return String(v);
}

// Conversions gone quiet. Conversions here are HubSpot offline imports dated to
// the CLICK, so recent days always read low — the rule compares a full 7-day
// window against the 60-day rate and only fires when an expected ≥5 became 0,
// which lag alone doesn't explain.
async function alertQuiet(c, meta) {
  const w = num(c.alerts.quiet_window_days) || 7;
  const end = dayET(-2);
  const start = dayET(-(w + 1));
  const bStart = dayET(-(w + 61));
  const bEnd = dayET(-(w + 2));
  const rows = await q`
    SELECT id,
           coalesce(sum(conversions) FILTER (WHERE date BETWEEN ${start} AND ${end}),0) AS recent,
           coalesce(sum(conversions) FILTER (WHERE date BETWEEN ${bStart} AND ${bEnd}),0) / 60 * ${w} AS expected,
           coalesce(sum(cost_micros) FILTER (WHERE date BETWEEN ${start} AND ${end}),0) / 1e6 AS sp
    FROM google.campaign_stats WHERE id=ANY(${idList(c.campaignIds)}::text[]) GROUP BY id`;
  const out = [];
  const tot = rows.reduce((a, r) => ({ recent: a.recent + num(r.recent), expected: a.expected + num(r.expected) }), { recent: 0, expected: 0 });
  if (tot.recent === 0 && tot.expected >= num(c.alerts.quiet_min_expected)) {
    out.push({
      type: "quiet_conversions",
      severity: "high",
      campaignId: null,
      campaign: "All core campaigns",
      text: `0 conversions across every core campaign in the last ${w} complete days, vs ~${tot.expected.toFixed(0)} expected. Possible tracking or offline-import break.`,
      metrics: tot,
    });
    return out;
  }
  for (const r of rows) {
    if (num(r.recent) === 0 && num(r.expected) >= num(c.alerts.quiet_min_expected)) {
      out.push({
        type: "quiet_conversions",
        severity: "warn",
        campaignId: String(r.id),
        campaign: meta[String(r.id)]?.label,
        text: `0 conversions in the last ${w} complete days (~${num(r.expected).toFixed(1)} expected) on ${usd(r.sp)} spend.`,
        metrics: { recent: num(r.recent), expected: num(r.expected), spend: num(r.sp) },
      });
    }
  }
  return out;
}

// Yesterday's spend ≥ 2× the trailing 14-day average and ≥ $500 above it.
// Yesterday may still be partial, which only makes this more conservative.
async function alertSpendSpike(c, meta) {
  const rows = await q`
    SELECT id,
           coalesce(sum(cost_micros) FILTER (WHERE date = ${dayET(-1)}),0) / 1e6 AS y,
           coalesce(sum(cost_micros) FILTER (WHERE date BETWEEN ${dayET(-15)} AND ${dayET(-2)}),0) / 1e6 / 14 AS avg14
    FROM google.campaign_stats WHERE id=ANY(${idList(c.campaignIds)}::text[]) GROUP BY id`;
  return rows
    .filter((r) => num(r.avg14) > 0 && num(r.y) >= num(r.avg14) * num(c.alerts.spike_ratio) && num(r.y) - num(r.avg14) >= num(c.alerts.spike_min_extra))
    .map((r) => ({
      type: "spend_spike",
      severity: "warn",
      campaignId: String(r.id),
      campaign: meta[String(r.id)]?.label,
      text: `Spent ${usd(r.y)} yesterday vs a ${usd(r.avg14)}/day 14-day average (${(num(r.y) / num(r.avg14)).toFixed(1)}×).`,
      metrics: { yesterday: num(r.y), avg14: num(r.avg14) },
    }));
}

// Enabled ads that Google disapproved. `prevIds` = ads already reported, so a
// long-running disapproval is a one-line reminder, not a daily wall.
async function alertDisapproved(c, meta, prevIds = new Set()) {
  const rows = await q`SELECT data->>'campaignId' cid,data->>'adGroupId' g,data->>'id' ad,data->>'name' nm
    FROM synced WHERE source='google' AND report='ads' AND data->>'status'='ENABLED' AND data->>'adGroupStatus'='ENABLED'
    AND data->>'approvalStatus'='DISAPPROVED' AND data->>'campaignId'=ANY(${c.campaignIds}::text[])`;
  const fresh = rows.filter((r) => !prevIds.has(String(r.ad)));
  const out = fresh.map((r) => ({
    type: "disapproved_ad",
    severity: "warn",
    campaignId: String(r.cid),
    campaign: meta[String(r.cid)]?.label,
    text: `Ad ${r.ad}${r.nm ? ` ("${r.nm}")` : ""} in ad group ${r.g} is DISAPPROVED and not serving.`,
    metrics: { adId: String(r.ad), adGroupId: String(r.g) },
  }));
  const ongoing = rows.length - fresh.length;
  if (ongoing > 0) {
    out.push({ type: "disapproved_ad", severity: "info", campaignId: null, campaign: "Core campaigns", text: `${ongoing} previously reported ad${ongoing === 1 ? " is" : "s are"} still disapproved.`, metrics: { ongoing } });
  }
  return { alerts: out, adIds: rows.map((r) => String(r.ad)) };
}

// Every final URL that took spend in the last 7 days, fetched for real.
async function alertLandingPages(c, meta) {
  const rows = await q`
    SELECT campaign_id, unexpanded_final_url AS u, sum(cost_micros)/1e6 AS sp
    FROM google.landing_page_stats
    WHERE campaign_id=ANY(${idList(c.campaignIds)}::text[]) AND date >= ${dayET(-7)}
    GROUP BY campaign_id, u HAVING sum(cost_micros)/1e6 > 0 ORDER BY sp DESC`;
  const urls = new Map();
  for (const r of rows) {
    const clean = String(r.u || "").split("{")[0].split("?")[0].trim();
    if (!/^https?:\/\//.test(clean)) continue;
    const e = urls.get(clean) || { url: clean, spend: 0, campaigns: new Set() };
    e.spend += num(r.sp);
    e.campaigns.add(String(r.campaign_id));
    urls.set(clean, e);
  }
  const list = [...urls.values()].sort((a, b) => b.spend - a.spend).slice(0, num(c.alerts.landing_page_max_urls) || 60);
  const out = [];
  let unverified = 0;
  await Promise.all(list.map(async (e) => {
    let status = null, err = null;
    try { status = (await require("./safe_fetch").safeFetch(e.url,{readBody:false,timeoutMs:12000})).status;
    } catch (x) { err = x.name === "AbortError" ? "timeout" : x.message; }
    // 403/429 = the site refused the checker, not a broken page — count it as
    // unverified instead of alerting (a false "page is down" every morning).
    if (status === 403 || status === 429) { unverified++; return; }
    if (err || status >= 400) {
      out.push({
        type: "landing_page",
        severity: "high",
        campaignId: [...e.campaigns][0],
        campaign: [...e.campaigns].map((id) => meta[id]?.label || id).join(", "),
        text: `${e.url} returned ${err ? err : `HTTP ${status}`}. It took ${usd(e.spend)} of spend in the last 7 days.`,
        metrics: { url: e.url, status, error: err, spend7: e.spend },
      });
    }
  }));
  return { alerts: out, checked: list.length, unverified };
}

// ===========================================================================
// 2. NEGATIVE-KEYWORD PROPOSALS
// ===========================================================================

// Everything that already blocks a term in a campaign: campaign negatives,
// ad-group negatives, and the shared lists attached to it.
async function existingNegatives(c, ids) {
  const out = Object.fromEntries(ids.map((id) => [id, []]));
  const rows = await q`SELECT campaign_id cid,keyword_text t,keyword_match_type m FROM google.criteria
    WHERE campaign_id=ANY(${ids}::text[]) AND negative AND status IS DISTINCT FROM 'REMOVED' AND keyword_text<>''`;
  for (const r of rows) out[r.cid].push({text:r.t,match:r.m});
  return out;
}

// Active positive keywords per campaign — a negative must never block its own
// campaign's keyword.
async function positiveKeywords(c, ids) {
  const rows = await q`SELECT campaign_id cid,keyword_text t,negative neg,status st FROM google.criteria
    WHERE campaign_id=ANY(${ids}::text[]) AND report='keywords'`;
  const out = Object.fromEntries(ids.map((id) => [id, new Set()]));
  for (const r of rows) if (!r.neg && r.st !== "REMOVED") out[String(r.cid)]?.add(norm(r.t));
  return out;
}

// Search terms tied to a real HubSpot outcome: a deal's utm_term, or the `kw=`
// value on a contact's first page view (our ads' final-URL param). A term that
// produced a deal is never proposed, whatever its Google conversion count says.
async function hubspotTerms(c) {
  const set = new Set();
  try {
    await sync.requireFresh("hubspot");
    const deals = await q`SELECT DISTINCT data->'properties'->>'utm_term' t FROM synced WHERE source='hubspot' AND report='deals' AND data->'properties'->>'utm_term'<>''`;
    for (const r of deals) set.add(norm(r.t));
    const contacts = await q`SELECT data->'properties'->>'hs_analytics_first_url' u FROM synced WHERE source='hubspot' AND report='contacts'`;
    for (const r of contacts) {
      const m = String(r.u).match(/[?&]kw=([^&#]*)/);
      if (m) { try { set.add(norm(decodeURIComponent(m[1].replace(/\+/g, " ")))); } catch { set.add(norm(m[1])); } }
    }
  } catch (e) {
    // Fail CLOSED: without this guard we could negate a deal-producing term, so
    // no proposals are made at all on a day it can't be checked.
    throw new Error(`HubSpot term guard unavailable (${e.message}) — no negatives proposed today`);
  }
  return set;
}

// prior: Set of "campaignId|term|match" for every term ever proposed (any status),
// so a rejected term is never re-proposed and nothing is queued twice.
async function proposeNegatives(c, meta, prior) {
  const ids = c.campaignIds.filter((id) => c.campaigns[id].negatives);
  if (!ids.length) return { proposals: [], stats: {} };
  const n = c.negatives;
  const since = dayET(-num(n.lookback_days));

  const [terms, everConverted, negs, positives, hsTerms] = await Promise.all([
    q`SELECT campaign_id AS cid, search_term AS t, sum(cost_micros)/1e6 AS sp, sum(clicks) AS cl, sum(conversions) AS cv
       FROM google.search_term_stats WHERE campaign_id=ANY(${idList(ids)}::text[]) AND date >= ${since}
       GROUP BY cid, t`,
    q`SELECT search_words AS t FROM google.search_term_stats GROUP BY t HAVING sum(conversions) > 0`,
    existingNegatives(c, ids),
    positiveKeywords(c, ids),
    hubspotTerms(c),
  ]);
  const converted = new Set(everConverted.map((r) => norm(r.t)));
  const intent = new RegExp(`\\b(${n.intent_regex})`, "i");
  const protect = new RegExp(`\\b(${n.protect_regex})\\b`, "i");
  const brand = c.brandTerms.map(norm).filter(Boolean).map(wordRe);
  const comps = c.competitorNames.map(norm).filter(Boolean).map(name => ({name,re:wordRe(name)}));
  const stats = { termsScanned: terms.length, skipped: {} };
  const skip = (why) => { stats.skipped[why] = (stats.skipped[why] || 0) + 1; };

  const proposals = [];
  const compAgg = Object.create(null); // cid -> competitor -> {spend, clicks, conv, terms[]}

  for (const r of terms) {
    const cid = String(r.cid);
    const role = c.campaigns[cid].role;
    const t = norm(r.t);
    const sp = num(r.sp), cv = num(r.cv), cl = num(r.cl);
    if (!t) continue;
    const comp = comps.find((x) => x.re.test(t));

    // Competitor names inside a non-brand campaign → aggregate; proposed below
    // as one PHRASE negative per competitor (the Competitors campaign owns them).
    if (comp && role === "nonbrand") {
      const a = ((compAgg[cid] ||= Object.create(null))[comp.name] ||= { spend: 0, clicks: 0, conv: 0, terms: [], hs: false, converted: false });
      a.spend += sp; a.clicks += cl; a.conv += cv; a.terms.push(t);
      if (hsTerms.has(t)) a.hs = true;
      if (converted.has(t)) a.converted = true;
      continue;
    }
    if (comp && role === "competitors") { skip("competitor term in Competitors campaign"); continue; }
    if (sp < num(n.min_spend)) continue;
    if (cv > 0) { skip("converted here"); continue; }
    if (brand.some((re) => re.test(t))) { skip("brand term"); continue; }
    if (converted.has(t)) { skip("converted in another campaign"); continue; }
    if (hsTerms.has(t)) { skip("tied to a HubSpot deal/contact"); continue; }
    if (positives[cid].has(t)) { skip("is this campaign's own keyword"); continue; }
    // A close variant of one of the campaign's own keywords ("crm software free
    // trial" in a campaign bidding on "free crm software") is core intent that is over-priced,
    // not irrelevant. That's a bidding problem; a negative would cut real demand.
    const ts = stems(t);
    if ([...positives[cid]].some((p) => stems(p).every((w) => ts.includes(w)))) { skip("close variant of own keyword"); continue; }
    if (protect.test(t)) { skip("product-intent term (bidding problem, not a negative)"); continue; }
    if (!validKeywordText(r.t)) { skip("not valid keyword text"); continue; }
    if (covered(t, negs[cid])) { skip("already blocked"); continue; }
    const key = `${cid}|${t}`;
    if (prior.has(key) || prior.has(key+"|"+n.match_type)) { skip("already proposed before"); continue; }
    const klass = intent.test(t) ? "review" : "junk";
    proposals.push({
      campaignId: cid,
      campaign: meta[cid].label,
      term: r.t,
      matchType: n.match_type,
      klass,
      reason: klass === "junk"
        ? `Off-topic. ${usd(sp)} spent, ${cl} click${cl === 1 ? "" : "s"}, 0 conversions in ${n.lookback_days}d, no HubSpot deal.`
        : `On-topic but wasted: ${usd(sp)} spent, ${cl} click${cl === 1 ? "" : "s"}, 0 conversions in ${n.lookback_days}d, no HubSpot deal. Check it isn't a query we want.`,
      metrics: { spend: sp, clicks: cl, conv: cv, lookbackDays: num(n.lookback_days) },
    });
  }

  for (const [cid, byComp] of Object.entries(compAgg)) {
    for (const [name, a] of Object.entries(byComp)) {
      if (a.spend < num(n.competitor_min_spend) || a.conv > 0 || a.hs || a.converted) continue;
      if (!validKeywordText(name) || covered(name, negs[cid])) continue;
      // A PHRASE negative on the name also blocks longer terms; make sure none of
      // this campaign's own keywords contain it.
      if ([...positives[cid]].some((p) => wordRe(name).test(p))) { skip("competitor name inside own keyword"); continue; }
      const key = `${cid}|${name}`;
      if (prior.has(key) || prior.has(key+"|PHRASE")) continue;
      proposals.push({
        campaignId: cid,
        campaign: meta[cid].label,
        term: name,
        matchType: "PHRASE",
        klass: "competitor",
        reason: `Competitor searches belong to the competitor campaign. ${a.terms.length} "${name}" term${a.terms.length === 1 ? "" : "s"} here cost ${usd(a.spend)}, 0 conversions in ${n.lookback_days}d.`,
        metrics: { spend: a.spend, clicks: a.clicks, conv: 0, terms: a.terms.slice(0, 10), lookbackDays: num(n.lookback_days) },
      });
    }
  }

  proposals.sort((a, b) => b.metrics.spend - a.metrics.spend);
  const capped = proposals.slice(0, num(n.max_per_run) || 30);
  stats.eligible = proposals.length;
  stats.proposed = capped.length;
  stats.deferred = proposals.length - capped.length; // picked up by later runs
  return { proposals: capped, stats };
}

// ===========================================================================
// 3. WEEKLY RECOMMENDATIONS (recommend-only)
// ===========================================================================
async function weekly(c, meta) {
  const ids = idList(c.campaignIds);
  const end = dayET(-2), start = dayET(-29), pEnd = dayET(-30), pStart = dayET(-57);
  const s90 = await require("./channels").rangeStart("google",92);
  const hi = num(c.weekly.high_cpc) || 100;

  const qualified = await require("./hubspot").qualifiedAvailable();
  const units=require("./hubspot").currencies("google");
  const [perf, cpcBand, lp, bidHist] = await Promise.all([
    q`SELECT id,
          coalesce(sum(cost_micros) FILTER (WHERE date BETWEEN ${start} AND ${end}),0)/1e6 AS sp,
          coalesce(sum(conversions) FILTER (WHERE date BETWEEN ${start} AND ${end}),0) AS cv,
          coalesce(sum(cost_micros) FILTER (WHERE date BETWEEN ${pStart} AND ${pEnd}),0)/1e6 AS psp,
          coalesce(sum(conversions) FILTER (WHERE date BETWEEN ${pStart} AND ${pEnd}),0) AS pcv,
          coalesce(sum(cost_micros) FILTER (WHERE date BETWEEN ${s90} AND ${end}),0)/1e6 AS sp90,
          coalesce(sum(cost_micros) FILTER (WHERE date BETWEEN ${dayET(-8)} AND ${end} AND ad_network_type != 'SEARCH'),0)/1e6 AS nonsearch,
          coalesce(sum(cost_micros) FILTER (WHERE date BETWEEN ${dayET(-8)} AND ${end}),0)/1e6 AS sp7
       FROM google.campaign_stats WHERE id=ANY(${ids}::text[]) GROUP BY id`,
    q`SELECT campaign_id AS cid, sum(sp) AS vis, coalesce(sum(sp) FILTER (WHERE sp/cl >= ${hi}),0) AS hi, coalesce(sum(cv) FILTER (WHERE sp/cl >= ${hi}),0) AS hicv
       FROM (SELECT campaign_id, date, search_term, sum(cost_micros)/1e6 AS sp, sum(clicks) AS cl, sum(conversions) AS cv
             FROM google.search_term_stats WHERE campaign_id=ANY(${ids}::text[]) AND date BETWEEN ${start} AND ${end} AND clicks > 0
             GROUP BY campaign_id, date, search_term) d
       GROUP BY cid`,
    q`SELECT campaign_id AS cid, unexpanded_final_url AS u, sum(cost_micros)/1e6 AS sp
       FROM google.landing_page_stats WHERE campaign_id=ANY(${ids}::text[]) AND date BETWEEN ${start} AND ${end} GROUP BY cid, u`,
    q`SELECT current_value->>'id' k,changed_at::date::text updated_at,previous,current_value
      FROM setting_changes JOIN ad_accounts USING(source,account)
      WHERE source='google' AND report='campaigns' AND changed_at>=${start} AND previous IS NOT NULL ORDER BY changed_at`,
  ]);

  // Bidding changes in the 28-day window (value-diffed like the change alerts).
  const bidChanges = {};
  const lastBidChange = {};
  const prev = {};
  for (const r of bidHist) {
    const k = String(r.k);
    const bid = b => [b.biddingStrategyType,b.targetCpa,b.targetRoas].join("|");
    if (bid(r.previous)!==bid(r.current_value)) {
      bidChanges[k] = (bidChanges[k] || 0)+1;
      lastBidChange[k] = { at:r.updated_at,from:r.previous.biddingStrategyType,to:r.current_value.biddingStrategyType };
    }
  }

  // Landing mix: share of spend NOT on an /ads/ page, the homepage or /pricing.
  const lpMix = {};
  for (const r of lp) {
    const cid = String(r.cid);
    const p = String(r.u || "").split("{")[0].split("?")[0].replace(/^https?:\/\/[^/]+/, "") || "/";
    const deep = !(p.startsWith("/ads/") || p === "/" || p.startsWith("/pricing"));
    const m = (lpMix[cid] ||= { total: 0, deep: 0 });
    m.total += num(r.sp);
    if (deep) m.deep += num(r.sp);
  }

  // HubSpot outcomes per campaign over 90 days, each metric on its own date:
  // deals by create date, qualified by qualified date (Settings
  // hubspot.qualified_date_field), won by close date. Multi-touch membership on
  // the source-detail field (hubspot.display.source_detail_2) / utm_campaign —
  // non-additive across campaigns, fine for a per-campaign ratio.
  const hs = {};
  const h = store.get("sources").hubspot;
  const startAt=s90+" 00:00:00 "+store.zone("google");
  const endAt=sync.shift(end,1)+" 00:00:00 "+store.zone("google");
  for (const id of c.campaignIds) {
    const pats = c.campaigns[id].hubspot || [];
    if (!pats.length) continue;
    try {
      const [r] = await q`WITH matches AS (SELECT
        nullif(data->'properties'->>'createdate','')::timestamptz <@ tstzrange(${startAt},${endAt},'[)') made,
        nullif(data->'properties'->>${h.qualified_date_field},'')::timestamptz <@ tstzrange(${startAt},${endAt},'[)') qual,
        (data->>'won')::boolean AND nullif(data->'properties'->>'closedate','')::timestamptz <@ tstzrange(${startAt},${endAt},'[)') won,
        coalesce(nullif(data->'properties'->>'amount_in_home_currency',''),nullif(data->'properties'->>'amount',''))::numeric amount
        FROM synced WHERE source='hubspot' AND report='deals' AND EXISTS (SELECT FROM unnest(${pats}::text[]) p
          WHERE strpos(lower(data->'properties'->>${h.display.source_detail_2}),lower(p))>0 OR strpos(lower(data->'properties'->>'utm_campaign'),lower(p))>0))
        SELECT count(*) FILTER(WHERE made) deals,count(*) FILTER(WHERE qual) qual,sum(amount) FILTER(WHERE qual) qamt,
          count(*) FILTER(WHERE won) won,sum(amount) FILTER(WHERE won) wamt FROM matches`;
      hs[id] = { ...units, deals: num(r?.deals), qual: qualified?num(r?.qual):null, qamt: qualified?num(r?.qamt):null, won: num(r?.won), wamt: num(r?.wamt) };
    } catch (e) { console.warn(`[gcore] hubspot ${id}: ${e.message}`); }
  }

  const rows = [];
  const recs = [];
  const add = (id, severity, text) => recs.push({ campaignId: id, campaign: meta[id].label, severity, text });

  for (const id of c.campaignIds) {
    const m = meta[id];
    if (m.status && m.status !== "ENABLED") continue;
    const p = perf.find((x) => String(x.id) === id) || {};
    const sp = num(p.sp), cv = num(p.cv), psp = num(p.psp), pcv = num(p.pcv);
    const cpa = cv ? sp / cv : null, pcpa = pcv ? psp / pcv : null;
    const h = hs[id] || null;
    const ppd = !units.currencyWarning && qualified && h && num(p.sp90) > 0 ? h.qamt / num(p.sp90) : null;
    const band = cpcBand.find((x) => String(x.cid) === id);
    const hiShare = band && num(band.vis) > 0 ? num(band.hi) / num(band.vis) : 0;
    const mix = lpMix[id];
    const deepShare = mix && mix.total > 0 ? mix.deep / mix.total : 0;
    // Last 7 days only, so a leak that was already fixed stops being flagged.
    const nonSearchShare = m.channel === "SEARCH" && num(p.sp7) > 0 ? num(p.nonsearch) / num(p.sp7) : 0;
    rows.push({ id, label: m.label, spend28: sp, conv28: cv, cpa28: cpa, cpaPrev: pcpa, spendPrev: psp, pipelinePerDollar90: ppd, hubspot90: h, bidding: m.bidding });

    if (cpa && pcpa && cpa >= pcpa * 1.3 && sp >= psp * 1.1)
      add(id, "high", `Cost per conversion rose ${pctd(cpa / pcpa - 1)} (${usd(pcpa)} → ${usd(cpa)}) while spend rose ${pctd(sp / psp - 1)}. Hold the budget until it recovers.`);
    if (["MAXIMIZE_CONVERSION_VALUE", "MAXIMIZE_CONVERSIONS"].includes(m.bidding) && !m.tcpa && !num(m.troas) && hiShare >= 0.2)
      add(id, "high", `${pctd(hiShare)} of visible search-term spend went to clicks ≥ ${usd(hi)} (${usd(band.hi)} for ${num(band.hicv).toFixed(1)} conv) under ${bidLabel(m.bidding)} with no target. A portfolio strategy with a max-CPC limit would stop these.`);
    if (nonSearchShare >= 0.05)
      add(id, "high", `${pctd(nonSearchShare)} of this Search campaign's spend in the last 7 days (${usd(p.nonsearch)}) ran outside Google Search. Turn off Display / Search Partners.`);
    if (deepShare >= 0.15 && mix.total >= 1000)
      add(id, "med", `${pctd(deepShare)} of spend (${usd(mix.deep)}) landed on blog / guide / tool pages, not an ad page, the homepage or /pricing. Add URL exclusions to final-URL expansion.`);
    if (ppd !== null && num(p.sp90) >= 10000 && ppd < 0.3)
      add(id, "med", `Weak pipeline return: ${usd(h.qamt)} qualified pipeline on ${usd(p.sp90)} spend in 90 days (${ppd.toFixed(2)} per unit spent).`);
    if (sp >= 2000 && cv === 0 && h && h.deals === 0)
      add(id, "med", `${usd(sp)} in 28 days with 0 conversions and 0 HubSpot deals in 90 days. Decide what this campaign is for, or move the money.`);
    const lb = lastBidChange[id];
    if (lb && (bidChanges[id] || 0) === 1 && cpa && pcpa && cpa >= pcpa * 1.5)
      add(id, "high", `Cost per conversion is up ${pctd(cpa / pcpa - 1)} (${usd(pcpa)} → ${usd(cpa)}) since the bid strategy changed from ${BID_LABEL[lb.from] || lb.from} to ${BID_LABEL[lb.to] || lb.to} on ${lb.at}. Consider reverting.`);
    if ((bidChanges[id] || 0) >= 2)
      add(id, "med", `Bid strategy changed ${bidChanges[id]}× in 28 days. Each change restarts learning; leave it for 4+ weeks.`);
    if (m.geo === "PRESENCE_OR_INTEREST" && m.channel === "SEARCH")
      add(id, "low", `Location targeting is "Presence or interest", so people outside the US/CA who search about it can see ads. Switch to "Presence".`);
    if (ppd !== null && ppd >= 2 && cpa && pcpa && cpa <= pcpa)
      add(id, "low", `Strongest return in the account (${ppd.toFixed(1)} pipeline per unit spent, CPA steady or better). Candidate for more budget.`);
  }
  const order = { high: 0, med: 1, low: 2 };
  recs.sort((a, b) => order[a.severity] - order[b.severity]);
  return { window: { start, end }, rows, recs };
}
const pctd = (x) => `${Math.round(x * 100)}%`;
const bidLabel = (b) => ({ MAXIMIZE_CONVERSION_VALUE: "Max Conversion Value", MAXIMIZE_CONVERSIONS: "Max Conversions" }[b] || b);
function usd(n) { return `${store.currency("google")||""} ${r0(n).toLocaleString("en-US")}`; }

// ===========================================================================
// Orchestration
// ===========================================================================
// ctx: { sinceIso, priorNegativeKeys:Set, reportedDisapprovedIds:Set, weekly:bool }
async function run(ctx = {}) {
  const c = config();
  const meta = await campaignMeta(c);
  const errors = [];
  const safe = async (name, fn, fallback) => {
    try { return await fn(); } catch (e) { errors.push(`${name}: ${e.message}`); console.error(`[gcore] ${name} failed:`, e.message); return fallback; }
  };

  const alerts = [];
  alerts.push(...await safe("network_leak", () => alertNetworkLeak(c, meta), []));
  alerts.push(...await safe("quiet", () => alertQuiet(c, meta), []));
  const lpRes = await safe("landing_pages", () => alertLandingPages(c, meta), { alerts: [], checked: 0 });
  alerts.push(...lpRes.alerts);
  const dis = await safe("disapproved", () => alertDisapproved(c, meta, ctx.reportedDisapprovedIds || new Set()), { alerts: [], adIds: [] });
  alerts.push(...dis.alerts);
  alerts.push(...await safe("spend_spike", () => alertSpendSpike(c, meta), []));
  alerts.push(...await safe("expensive_clicks", () => alertExpensiveClicks(c, meta), []));
  alerts.push(...await safe("changes", () => alertChanges(c, meta, ctx.sinceIso), []));

  const neg = await safe("negatives", () => proposeNegatives(c, meta, ctx.priorNegativeKeys || new Set()), { proposals: [], stats: { error: true } });

  const isWeekly = ctx.weekly ?? (new Date(new Date().toLocaleString("en-US", { timeZone: store.zone("google") })).getDay() === num(c.weekly.weekday));
  const wk = isWeekly ? await safe("weekly", () => weekly(c, meta), null) : null;

  return {
    alerts,
    proposals: neg.proposals,
    negativeStats: neg.stats,
    weekly: wk,
    disapprovedAdIds: dis.adIds,
    landingPagesChecked: lpRes.checked,
    campaigns: Object.values(meta).map((m) => ({ id: m.id, label: m.label, status: m.status, channel: m.channel, bidding: m.bidding })),
    errors,
  };
}

// ===========================================================================
// Apply / undo (web service only — needs the Google Ads credentials)
// ===========================================================================
function newBatchKey() {
  return crypto.randomBytes(12).toString("hex");
}

async function applyNegative(google, n, { validateOnly = false } = {}) {
  const cid = google.customerId();
  const res = await google.mutate("campaignCriteria", [{
    create: {
      campaign: `customers/${cid}/campaigns/${n.campaign_id}`,
      negative: true,
      keyword: { text: n.term, matchType: n.match_type },
    },
  }], { validateOnly, scope:"core" });
  return res.results?.[0]?.resourceName || null;
}

async function removeNegative(google, resourceName) {
  await google.mutate("campaignCriteria", [{ remove: resourceName }], {scope:"core"});
}

module.exports = {
  config,
  run,
  newBatchKey,
  applyNegative,
  removeNegative,
  // exported for tests
  _covered: covered,
  _validKeywordText: validKeywordText,
};
