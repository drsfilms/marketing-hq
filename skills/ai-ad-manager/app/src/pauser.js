"use strict";

// ===========================================================================
// PAUSE ENGINE — the decision layer that keeps the ad account from silting up.
//
// WHY THIS EXISTS. When ads launch faster than they are retired, Meta's delivery
// concentrates on a handful and the MEDIAN active ad gets almost no impressions.
// Nothing is being tested; everything is being starved. Winners can't scale and
// new ads can't get a fair read. This engine retires the losers so the survivors
// get real delivery.
//
// THE LOAD-BEARING CONSTRAINT: CTR DOES NOT PREDICT CONVERSION.
// A low-CTR ad can be the account's best cost-per-conversion, and a high-CTR ad
// can drive many clicks and zero conversions. A CTR-only pauser would delete the
// best performer and protect a dud. Hence the absolute conversion guardrail
// below: CTR selects candidates, conversions veto. Do not "simplify" that away.
//
// CALIBRATION (all thresholds are dials, env-overridable; defaults; tune per account):
//   - provenCac: cost per conversion of concepts with 2+ conversions — the
//     honest bar (the blended figure includes all the waste).
//   - conceptSpendLimit: spend a concept may burn with zero conversions. Aim for
//     2-3x provenCac. Lower fires earlier and retires concepts more aggressively.
//   - Anchoring on the blended cost/conversion and tripling it tends to give a
//     rule that never fires: waste is usually a long tail of small duds, not a
//     few big losers, which is why the peer-CTR rule and the active-ad cap do the
//     real work.
//   Every guardrail is a zero vs non-zero conversion test, so a double-counted
//   conversion (see conversions.js) changes the CAC figures but not which ads pause.
// ===========================================================================

const db = require("./db");
const meta = require("./meta");
const sync = require("./sync");
const sources = require("./sources");
const num = (value,fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
function config() {
  return { ...sources.raw.pauser, live:require("./actions").live("pause") };
}

async function fetchRoster() {
  const {rows} = await db.pool.query(`SELECT a.data AS ad,s.data->>'name' AS name, h.first_day::text, a.zone FROM synced a
    LEFT JOIN sync_state h ON h.source=a.source AND h.account=a.account AND h.report='adDays'
    LEFT JOIN synced s ON s.source='meta' AND s.report='adSets' AND s.data->>'id'=a.data->>'adset_id'
    WHERE a.source='meta' AND a.report='ads'`);
  return rows.map(({ad,name,first_day,zone}) => {
    const created = Date.parse(ad.created_time);
    const day = Number.isFinite(created) ? sync.today(zone,created) : null;
    let missing = null;
    if (!first_day) missing = "No complete ad history yet. Sync Meta first.";
    else if (!day) missing = "Creation date missing. Cannot verify lifetime conversions.";
    else if (day < first_day) missing = `Created ${day}. Synced history starts ${first_day}. Earlier conversions are unknown.`;
    return { adId:ad.id, adName:ad.name, adSetId:ad.adset_id, adSetName:name,
      effectiveStatus:ad.effective_status, status:ad.status, createdTime:ad.created_time, missing };
  });
}

async function fetchPerformance() {
  const {rows} = await db.pool.query(`SELECT ad_id,
    sum(spend) FILTER(WHERE day>=today-7) spend7,sum(impressions) FILTER(WHERE day>=today-7) impr7,
    sum(clicks) FILTER(WHERE day>=today-7) clicks7,sum(spend) FILTER(WHERE day>=today-14) spend14,
    sum(impressions) FILTER(WHERE day>=today-14) impr14,sum(clicks) FILTER(WHERE day>=today-14) clicks14,
    sum(spend) FILTER(WHERE day>=$2) "spendAll",sum(impressions) FILTER(WHERE day>=$2) "imprAll",
    sum(clicks) FILTER(WHERE day>=$2) "clicksAll",sum((actions->>$1)::numeric) conversions,
    (array_agg(ad_name ORDER BY day DESC) FILTER(WHERE ad_name IS NOT NULL))[1] AS name
    FROM meta_stats WHERE report='adDays' GROUP BY ad_id`,
    [require("./conversions").action(),sources.META_LAUNCH_DATE]);
  return new Map(rows.map(({ad_id,name,...r}) => [ad_id,{ name,
    ...Object.fromEntries(Object.entries(r).map(([k,v]) => [k,num(v,0)])) } ]));
}

const ZERO = {
  spend7: 0, impr7: 0, clicks7: 0, spend14: 0, impr14: 0, clicks14: 0,
  spendAll: 0, imprAll: 0, clicksAll: 0, conversions: 0,
};

function ctr(clicks, impressions) {
  return impressions > 0 ? clicks / impressions : 0;
}

// --- Rule evaluation --------------------------------------------------------

/**
 * Score the whole account and return the pause decisions, worst-first.
 *
 * Pure analysis — touches nothing. `preview()` and `run()` share it, so the
 * dry-run hit list is byte-for-byte the same reasoning the live sweep uses.
 *
 * @returns {Promise<{config, generatedAt, totals, decisions, spared, adSets}>}
 */
async function evaluate() {
  const cfg = config();
  const [roster, perfByAd, alreadyPaused] = await Promise.all([
    fetchRoster(),
    fetchPerformance(),
    db.pausedAdIds(),
  ]);
  const alreadyPausedSet = new Set(alreadyPaused);

  const graceMs = cfg.newAdGraceDays * 86400 * 1000;
  const now = Date.now();
  const active = roster
    // A pause made after the last sync still
    // reads ACTIVE here. Drop the ones we know we already retired.
    .filter((a) => a.effectiveStatus === "ACTIVE" && !alreadyPausedSet.has(a.adId))
    .map((a) => {
      const created = a.createdTime ? Date.parse(a.createdTime) : NaN;
      const ageDays = Number.isFinite(created) ? (now - created) / 86400000 : null;
      return {
        ...a,
        perf: perfByAd.get(a.adId) || ZERO,
        ageDays,
        isNew: Number.isFinite(created) ? now - created < graceMs : false,
      };
    });

  // --- Ad-set aggregates (for peer CTR + the active cap) --------------------
  const adSets = new Map();
  for (const ad of active) {
    let s = adSets.get(ad.adSetId);
    if (!s) {
      s = {
        adSetId: ad.adSetId, adSetName: ad.adSetName, activeAds: 0,
        impr7: 0, clicks7: 0, impr14: 0, clicks14: 0, spend14: 0, delivering: 0,
      };
      adSets.set(ad.adSetId, s);
    }
    s.activeAds += 1;
    s.impr7 += ad.perf.impr7; s.clicks7 += ad.perf.clicks7;
    s.impr14 += ad.perf.impr14; s.clicks14 += ad.perf.clicks14;
    s.spend14 += ad.perf.spend14;
    if (ad.perf.impr14 > 0) s.delivering += 1;
  }

  // --- Concept rollup (medium-term rule) -----------------------------------
  // The same creative runs in up to 7 ad sets with wildly different CTR, but a
  // single instance accumulates spend far too slowly to ever judge on
  // conversions — a single ad rarely spends enough on its own.
  // Rolling up by ad_name is what makes the conversion test possible at all.
  // Rollup spans EVERY instance since launch (paused and archived included), so
  // a concept's full history counts against it, not just what's live today.
  const concepts = new Map();
  const names = new Map(roster.map(a=>[a.adId,a.adName]));
  const incomplete = new Set(roster.filter(a=>a.missing).map(a=>a.adName));
  for (const [id,p] of perfByAd) {
    const name = names.get(id) || p.name;
    if (!name || incomplete.has(name)) continue;
    let c = concepts.get(name);
    if (!c) {
      c = { concept: name, spendAll: 0, conversions: 0, imprAll: 0, clicksAll: 0, instances: 0 };
      concepts.set(name, c);
    }
    c.spendAll += p.spendAll;
    c.conversions += p.conversions;
    c.imprAll += p.imprAll;
    c.clicksAll += p.clicksAll;
    c.instances += 1;
  }

  const decisions = [];
  const spared = [];

  const push = (ad, rule, priority, reason, metrics) =>
    decisions.push({
      adId: ad.adId, adName: ad.adName, adSetId: ad.adSetId, adSetName: ad.adSetName,
      rule, priority, reason, metrics,
      spend14: Math.round(ad.perf.spend14 * 100) / 100,
      conversions: ad.perf.conversions,
    });

  for (const ad of active) {
    const p = ad.perf;

    // ---- GUARDRAIL 1 (absolute): any conversion makes an ad untouchable ----
    // This is the guardrail that stops the engine being actively harmful. Three
    // of the fifteen ads the peer-CTR rule flags today are converters, including
    // the single best one in the account.
    if (p.conversions > 0) {
      spared.push({
        adId: ad.adId, adName: ad.adName, adSetName: ad.adSetName,
        guardrail: "has_conversions", conversions: p.conversions,
        note: `${p.conversions} conversion(s) — never pause on delivery metrics`,
      });
      continue;
    }

    if (ad.missing) {
      spared.push({adId:ad.adId, adName:ad.adName, adSetName:ad.adSetName,
        guardrail:"incomplete_history", note:ad.missing});
      continue;
    }

    // ---- RULE 1: dead_clicks ----------------------------------------------
    if (p.impr14 >= cfg.minImpressions && p.clicks14 <= cfg.deadClickMax) {
      push(ad, "dead_clicks", 1,
        `${p.impr14.toLocaleString()} impressions in 14d for ${p.clicks14} click(s) — the ad or its destination is broken`,
        { impressions14: p.impr14, clicks14: p.clicks14, spend14: p.spend14 });
      continue;
    }

    // ---- RULE 2: peer_ctr (must fail BOTH windows) ------------------------
    // The candidate is excluded from its own benchmark — otherwise a dominant ad
    // is compared against itself and can never look bad.
    const s = adSets.get(ad.adSetId);
    const peer7 = { impr: s.impr7 - p.impr7, clicks: s.clicks7 - p.clicks7 };
    const peer14 = { impr: s.impr14 - p.impr14, clicks: s.clicks14 - p.clicks14 };
    const peerCtr7 = ctr(peer7.clicks, peer7.impr);
    const peerCtr14 = ctr(peer14.clicks, peer14.impr);
    const adCtr7 = ctr(p.clicks7, p.impr7);
    const adCtr14 = ctr(p.clicks14, p.impr14);

    const peerVolumeOk =
      peer14.impr >= cfg.minPeerImpressions && s.delivering - 1 >= cfg.minPeerAds;
    const fails7 =
      p.impr7 >= cfg.minImpressions && peerCtr7 > 0 && adCtr7 < cfg.peerCtrRatio * peerCtr7;
    const fails14 =
      p.impr14 >= cfg.minImpressions && peerCtr14 > 0 && adCtr14 < cfg.peerCtrRatio * peerCtr14;

    if (peerVolumeOk && fails7 && fails14 && ad.isNew) {
      spared.push({
        adId: ad.adId, adName: ad.adName, adSetName: ad.adSetName,
        guardrail: "new_ad_grace",
        note: `${ad.ageDays.toFixed(1)}d old — inside the ${cfg.newAdGraceDays}-day grace window, ` +
          `weak CTR so far but not yet a fair test`,
      });
      continue;
    }
    if (peerVolumeOk && fails7 && fails14) {
      push(ad, "peer_ctr", 2,
        `CTR ${(adCtr14 * 100).toFixed(2)}% vs ad-set peers ${(peerCtr14 * 100).toFixed(2)}% ` +
        `(${Math.round((adCtr14 / peerCtr14) * 100)}% of peer) — confirmed on both 7d and 14d, no conversions`,
        {
          ctr7: adCtr7, peerCtr7, ctr14: adCtr14, peerCtr14,
          pctOfPeer14: Math.round((adCtr14 / peerCtr14) * 100),
          impressions7: p.impr7, impressions14: p.impr14, spend14: p.spend14,
        });
      continue;
    }

    // ---- RULE 3: concept_no_conversions -----------------------------------
    const c = ad.adName ? concepts.get(ad.adName) : null;
    if (c && c.spendAll >= cfg.conceptSpendLimit && c.conversions === 0) {
      push(ad, "concept_no_conversions", 3,
        `concept "${c.concept}" has spent ${require("./config_store").moneyPrefix("meta")}${Math.round(c.spendAll).toLocaleString()} across ` +
        `${c.instances} ad set instance(s) since launch with zero conversions — ` +
        `past the ${require("./config_store").moneyPrefix("meta")}${cfg.conceptSpendLimit.toLocaleString()} limit, against the ` +
        `${require("./config_store").moneyPrefix("meta")}${cfg.provenCac.toLocaleString()} a proven concept needs per conversion`,
        {
          concept: c.concept, conceptSpend: Math.round(c.spendAll),
          conceptConversions: 0, conceptInstances: c.instances,
          conceptCtr: ctr(c.clicksAll, c.imprAll),
        });
      continue;
    }
  }

  // ---- RULE 4: active_cap ------------------------------------------------
  // The mechanism that actually makes space. Ranked LEAST-HARM FIRST: ads that
  // never got delivery are pure clutter (no evidence to lose by retiring them),
  // then the weakest evidence-bearing ads by peer-relative CTR.
  const alreadyPausing = new Set(decisions.map((d) => d.adId));
  for (const s of adSets.values()) {
    const overflow = s.activeAds - cfg.activeCap;
    if (overflow <= 0) continue;

    // Only concentrate delivery where there IS delivery. A switched-off ad set
    // can hold 21 active ads and spend $0 — thinning it changes nothing today and
    // costs work the day it gets switched back on.
    if (s.spend14 < cfg.minAdSetSpend14) {
      spared.push({
        adSetId: s.adSetId, adSetName: s.adSetName, guardrail: "ad_set_not_delivering",
        note: `${s.activeAds} active ads but only ${require("./config_store").moneyPrefix("meta")}${Math.round(s.spend14)} spent in 14d — ` +
          `ad set isn't delivering, so the cap has nothing to concentrate`,
      });
      continue;
    }

    const peerCtr14 = ctr(s.clicks14, s.impr14);
    const eligible = active
      .filter((a) =>
        a.adSetId === s.adSetId &&
        !a.missing && a.perf.conversions === 0 &&
        !alreadyPausing.has(a.adId) &&
        !a.isNew) // new ads are what the cap is making space FOR
      .map((a) => ({
        ad: a,
        // Below the evidence floor after the grace window means Meta has had the
        // ad for days and still won't spend on it. That IS a signal — the auction
        // has judged it — and it's the cheapest thing to retire, because there is
        // no measurable result to throw away.
        starved: a.perf.impr14 < cfg.minImpressions,
        ratio: peerCtr14 > 0 ? ctr(a.perf.clicks14, a.perf.impr14) / peerCtr14 : 0,
      }))
      .sort((x, y) => {
        if (x.starved !== y.starved) return x.starved ? -1 : 1;
        if (x.starved) return x.ad.perf.impr14 - y.ad.perf.impr14;
        return x.ratio - y.ratio;
      });

    // Rules 1-3 may already be retiring some of this ad set's ads, so only ask
    // the cap for the shortfall that remains.
    const alreadyHere = decisions.filter((d) => d.adSetId === s.adSetId).length;
    const need = overflow - alreadyHere;
    for (const e of eligible.slice(0, Math.max(0, need))) {
      push(e.ad, "active_cap", 4,
        `ad set has ${s.activeAds} active ads (cap ${cfg.activeCap}) — ` +
        (e.starved
          ? `starved at ${e.ad.perf.impr14.toLocaleString()} impressions in 14d ` +
            `(under the ${cfg.minImpressions.toLocaleString()} needed to judge it) ` +
            `after ${e.ad.ageDays === null ? "?" : Math.round(e.ad.ageDays)}d live`
          : `weakest of the set at ${Math.round(e.ratio * 100)}% of peer CTR`),
        {
          adSetActiveAds: s.activeAds, cap: cfg.activeCap,
          starved: e.starved, ageDays: e.ad.ageDays,
          impressions14: e.ad.perf.impr14, pctOfPeer14: Math.round(e.ratio * 100),
          spend14: e.ad.perf.spend14,
        });
      alreadyPausing.add(e.ad.adId);
    }
  }

  // ---- GUARDRAIL 2 (absolute): never take an ad set to zero active ads ----
  // Applied last, after every rule has had its say, so it can see the full
  // proposed damage per ad set rather than one decision at a time.
  const perfOf = new Map(active.map((a) => [a.adId, a.perf]));
  const reprieved = new Set();
  for (const s of adSets.values()) {
    const forSet = decisions.filter((d) => d.adSetId === s.adSetId);
    if (forSet.length < s.activeAds) continue; // ad set keeps at least one ad

    // Every ad in the set is slated for pausing, which would take it to zero
    // delivery. Keep the best of a bad bunch, chosen explicitly: highest 14d CTR,
    // then most impressions. Never leave the choice to array order.
    const keep = forSet
      .map((d) => ({ d, p: perfOf.get(d.adId) || ZERO }))
      .sort((x, y) => ctr(y.p.clicks14, y.p.impr14) - ctr(x.p.clicks14, x.p.impr14) || y.p.impr14 - x.p.impr14)[0];
    reprieved.add(keep.d.adId);
    spared.push({
      adId: keep.d.adId, adName: keep.d.adName, adSetName: keep.d.adSetName,
      guardrail: "last_active_in_ad_set",
      note: `pausing all ${s.activeAds} ads would take "${keep.d.adSetName}" to zero delivery — ` +
        `kept as its strongest remaining ad (CTR ${(ctr(keep.p.clicks14, keep.p.impr14) * 100).toFixed(2)}%)`,
    });
  }
  const kept = decisions.filter((d) => !reprieved.has(d.adId));

  // Worst-first ordering: rule precedence, then biggest recent waste.
  kept.sort((a, b) => a.priority - b.priority || b.spend14 - a.spend14);

  // --- Budget allocation: QUALITY RULES FIRST, cap takes the remainder -------
  // The quality rules (dead_clicks, peer_ctr, concept_no_conversions) judge an ad
  // on its own performance. active_cap judges only its neighbours' crowding — a
  // weaker reason to retire something, and one that regenerates every day as long
  // as an ad set is over the cap. Letting the two compete for one budget meant
  // crowding evicted genuine failures from the run. So they no longer compete:
  // quality rules draw from the full budget, and the cap spends only what's left,
  // bounded by its own quota. Anything unfunded rolls to the next run.
  const quality = kept.filter((d) => d.rule !== "active_cap");
  const capRule = kept.filter((d) => d.rule === "active_cap");

  const qualityFunded = quality.slice(0, cfg.maxPausesPerRun);
  const capBudget = Math.max(
    0,
    Math.min(cfg.maxCapPausesPerRun, cfg.maxPausesPerRun - qualityFunded.length)
  );
  const capFunded = capRule.slice(0, capBudget);

  const capped = [...qualityFunded, ...capFunded];
  const deferred = [...quality.slice(qualityFunded.length), ...capRule.slice(capFunded.length)];

  return {
    generatedAt: new Date().toISOString(),
    config: cfg,
    totals: {
      activeAds: active.length,
      excludedAlreadyPaused: roster.filter(
        (a) => a.effectiveStatus === "ACTIVE" && alreadyPausedSet.has(a.adId)
      ).length,
      adSets: adSets.size,
      spend14: Math.round([...adSets.values()].reduce((t, s) => t + s.spend14, 0)),
      proposed: capped.length,
      byQualityRules: qualityFunded.length,
      byActiveCap: capFunded.length,
      capQuota: cfg.maxCapPausesPerRun,
      deferredByCap: capRule.length - capFunded.length,
      deferred: deferred.length,
      sparedByGuardrail: spared.length,
      incompleteHistory: spared.filter(s=>s.guardrail==="incomplete_history").length,
      spendFreed14: Math.round(capped.reduce((t, d) => t + d.spend14, 0)),
    },
    decisions: capped,
    deferred,
    spared,
    adSets: [...adSets.values()]
      .map((s) => ({
        adSetId: s.adSetId, adSetName: s.adSetName, activeAds: s.activeAds,
        overCap: Math.max(0, s.activeAds - cfg.activeCap),
        spend14: Math.round(s.spend14),
        ctr14: ctr(s.clicks14, s.impr14),
        pausing: capped.filter((d) => d.adSetId === s.adSetId).length,
      }))
      .sort((a, b) => b.activeAds - a.activeAds),
  };
}

/** Dry run: the full hit list with reasons, guaranteed to touch nothing. */
async function preview() {
  const result = await evaluate();
  const dataStale = await dataStaleness();
  if (dataStale) result.totals.dataStale=dataStale;
  return { ...result, mode: "preview", wouldPause: result.decisions.length };
}

/**
 * Execute the sweep.
 *
 * Re-reads each candidate's live status from the Graph API before pausing it.
 * The synced data is a snapshot and can lag; without this check the
 * engine can act on an ad someone already paused by hand. Bounded at
 * maxPausesPerRun calls, well inside the account's request budget (Meta code 17
 * "too many API calls" has bitten this project before — see README).
 */
async function dataStaleness() {
  if (!sources.META_CONVERSION) return "Choose the conversion action before pausing";
  if (!await require("./config_store").conversionSeen()) return "The selected conversion has no rows in the imported history";
  const f = await sync.freshness("meta",["adSets","ads","adDays"]);
  return f.stale ? f.error || "Meta data is stale. Sync before pausing." : null;
}

async function run({ actor = "pauser", runId } = {}) {
  const cfg = config();
  const result = await evaluate();
  const stale = await dataStaleness();
  if (stale) result.totals = { ...result.totals, dataStale: stale };
  const armed = cfg.live && !stale;
  const results = [];

  const ownRun = !runId && result.decisions.length;
  if (ownRun) runId=(await db.startPauseRun({trigger:actor,mode:armed?"live":"dry-run",config:cfg})).id;
  if (runId) await db.recordPauseDecisions(runId,result.decisions.map(d=>({...d,dryRun:!armed,skipped:"Not completed"})));
  for (const d of result.decisions) {
    const outcome = { ...d, executed: false, dryRun: !armed, error: null };
    try {
      if (!armed) outcome.skipped=stale || "Pause writes are off";
      else {
        const current=await meta.adStatus(d.adId);
        if (current.error) throw Error(current.error);
        if (current.status?.toUpperCase()!=="ACTIVE") outcome.skipped=`already ${current.status || "unknown"} on Meta`;
        else {
          const r=await meta.setAdStatus(d.adId,"PAUSED","pause");
          outcome.executed=!r.dryRun;
          outcome.dryRun=Boolean(r.dryRun);
        }
      }
    } catch (e) {
      outcome.error=e.message;
    }
    await db.pool.query(`UPDATE pause_decisions SET executed=$3,dry_run=$4,skipped=$5,error=$6 WHERE run_id=$1 AND ad_id=$2`,
      [runId,d.adId,outcome.executed,outcome.dryRun,outcome.skipped||null,outcome.error]);
    results.push(outcome);
  }

  const summary={
    ...result,
    mode: armed ? "live" : "dry-run",
    armed,
    decisions: results,
    executed: results.filter((r) => r.executed).length,
    failed: results.filter((r) => r.error).length,
    skipped: results.filter((r) => r.skipped).length,
  };
  if (ownRun) await db.finishPauseRun(runId,summary);
  return summary;
}

module.exports = { evaluate, preview, run, config, get LAUNCH_DATE() { return sources.META_LAUNCH_DATE; } };
