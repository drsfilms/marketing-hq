#!/usr/bin/env node
"use strict";

// Print the latest sweep or preview a pause decision.
// Usage:
//   node bin/pause-report.js                 # report the latest recorded sweep
//   node bin/pause-report.js --run           # trigger a sweep first, then report
//   node bin/pause-report.js --preview       # report the DRY-RUN hit list instead
//   node bin/pause-report.js --run-id 7      # report one specific past sweep
//   node bin/pause-report.js --json          # raw JSON instead of markdown
//
// Exit codes: 0 ok · 3 app unreachable / not signed in · 4 bad input

const path = require("path");
const os = require("os");

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : null;
};

const {get:appGet,post:appPost,appUrl}=require("./_app");

// --- formatting -------------------------------------------------------------
const RULE_LABELS = {
  dead_clicks: "Spend, no clicks",
  peer_ctr: "CTR far below its ad-set peers",
  concept_no_conversions: "Concept over the spend limit, zero conversions",
  active_cap: "Over the active-ad cap",
};
const GUARD_LABELS = {
  has_conversions: "have conversions",
  incomplete_history: "lack lifetime history",
  new_ad_grace: "too new to judge",
  last_active_in_ad_set: "last ad in their ad set",
  ad_set_not_delivering: "in ad sets that aren't delivering",
};

let currency;
const usd = (n) => `${currency} ${Math.round(Number(n) || 0).toLocaleString()}`;
const pct = (n) => `${(Number(n) * 100).toFixed(2)}%`;

// A one-line "why" built from the metrics the rule fired on. The full sentence
// in `reason` is right for the dashboard and for an audit three weeks later, but
// 25 of them makes a Slack post nobody reads — and the numbers are the part that
// tell a reviewer whether the call was correct. `--full` restores the sentences.
function shortWhy(r) {
  const m = r.metrics || {};
  switch (r.rule) {
    case "peer_ctr":
      return `${m.pctOfPeer14}% of peer CTR (${pct(m.ctr14)} vs ${pct(m.peerCtr14)})`;
    case "concept_no_conversions":
      return `concept spent ${usd(m.conceptSpend)} across ${m.conceptInstances} ad set${m.conceptInstances === 1 ? "" : "s"}, 0 conversions`;
    case "active_cap":
      return m.starved
        ? `starved — ${Number(m.impressions14 || 0).toLocaleString()} impressions in 14d after ${Math.round(m.ageDays || 0)}d live`
        : `weakest in the set at ${m.pctOfPeer14}% of peer CTR`;
    case "dead_clicks":
      return `${Number(m.impressions14 || 0).toLocaleString()} impressions, ${m.clicks14} click${m.clicks14 === 1 ? "" : "s"}`;
    default:
      return r.reason || "";
  }
}

function groupBy(rows, key) {
  const m = new Map();
  for (const r of rows) {
    const k = r[key];
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
}

// Markdown out — /ad-pause converts to Slack mrkdwn when it posts. Kept as plain
// markdown so the same output is readable in a terminal and pasteable anywhere.
function render({ mode, rows, totals, config, adSets, spared, when, dashboardUrl, armed }) {
  const out = [];
  const paused = rows.filter((r) => r.executed !== false);
  const n = paused.length;

  out.push(
    armed
      ? `**Ad pauser — ${n} ad${n === 1 ? "" : "s"} paused**`
      : `**Ad pauser — DRY RUN, ${rows.length} ad${rows.length === 1 ? "" : "s"} would be paused**`
  );
  if (when) out.push(`_${when}_`);
  out.push("");

  if (totals) {
    out.push(
      `${Number(totals.activeAds || 0).toLocaleString()} active ads across ${totals.adSets || 0} ad sets · ` +
        `${usd(totals.spend14)} spent in the last 14 days`
    );
  }
  if (!armed) {
    out.push(`Not armed yet — nothing was touched on Meta. This is what it would do once armed.`);
  }
  out.push("");

  if (!rows.length) {
    out.push(`Nothing met the pause criteria today.`);
  } else {
    if (totals && totals.spendFreed14) out.push(`Freeing ${usd(totals.spendFreed14)} of 14-day spend.`);
    out.push("");
    const full = has("--full");
    for (const [rule, group] of groupBy(rows, "rule")) {
      out.push(`**${RULE_LABELS[rule] || rule}** — ${group.length}`);
      for (const r of group) {
        const name = r.ad_name || r.adName || r.ad_id || r.adId;
        const set = r.ad_set_name || r.adSetName || "?";
        const spend = r.spend_14d != null ? r.spend_14d : r.spend14;
        if (full) {
          out.push(`- \`${name}\` in ${set} — ${usd(spend)}/14d`);
          if (r.reason) out.push(`  ${r.reason}`);
        } else {
          out.push(`- \`${name}\` · ${set} · ${usd(spend)}/14d · ${shortWhy(r)}`);
        }
      }
      out.push("");
    }
  }

  if (spared && spared.length) {
    const counts = groupBy(spared, "guardrail");
    out.push(
      `**${spared.length} protected** — ` +
        [...counts].map(([g, list]) => `${list.length} ${GUARD_LABELS[g] || g}`).join(", ") +
        "."
    );
    // Name the converters explicitly. This is the guardrail that stops the engine
    // being harmful, and seeing it work is the whole reason to trust the rest.
    const conv = spared.filter((s) => s.guardrail === "has_conversions" && s.conversions >= 2);
    if (conv.length) {
      out.push(
        `Kept despite weak delivery: ` +
          conv.slice(0, 6).map((s) => `\`${s.adName}\` (${s.conversions} conv)`).join(", ") +
          (conv.length > 6 ? `, +${conv.length - 6} more` : "")
      );
    }
    out.push("");
  }

  if (totals && totals.deferred) {
    // Distinguish the two reasons a decision was held back. "The rules found more
    // than we allow per day" and "the crowding rule is rate-limited on purpose"
    // are different facts, and conflating them makes a deliberate throttle look
    // like a backlog.
    const capHeld = totals.deferredByCap || 0;
    const other = totals.deferred - capHeld;
    if (other > 0) {
      out.push(`${other} more qualified but hit the ${config.maxPausesPerRun}/run limit — they roll to tomorrow.`);
    }
    if (capHeld > 0) {
      out.push(
        `${capHeld} crowded-ad-set retirements held back — the cap rule is limited to ` +
          `${totals.capQuota}/run so the performance rules always go first.`
      );
    }
  }

  const over = (adSets || []).filter((s) => s.overCap > 0 && s.spend14 >= (config.minAdSetSpend14 || 0));
  if (over.length) {
    out.push(
      `Still over the ${config.activeCap}-ad cap: ` +
        over.map((s) => `${s.adSetName} (${s.activeAds})`).join(" · ")
    );
  }

  const failed = rows.filter((r) => r.error);
  if (failed.length) out.push(`\n:warning: ${failed.length} pause(s) failed — check the dashboard.`);

  if (dashboardUrl) out.push(`\n[Review or resume any of these](${dashboardUrl})`);
  return out.join("\n");
}

function main() {
  const base=appUrl();

  const dashboardUrl = `${base}/#pauser`;

  try {
    currency=appGet("/api/config").currencies.meta || "";
    // --preview reports the live dry-run evaluation instead of a recorded sweep.
    if (has("--preview")) {
      const d = appGet("/api/pauser/preview");
      const body = render({
        mode: "preview", rows: d.decisions, totals: d.totals, config: d.config,
        adSets: d.adSets, spared: d.spared, dashboardUrl,
        armed: false, when: "live preview — not a recorded sweep",
      });
      console.log(has("--json") ? JSON.stringify(d, null, 2) : body);
      return;
    }

    // --run triggers a real sweep (subject to the same two locks) then reports it.
    let runId = val("--run-id");
    if (has("--run")) {
      const r = appPost("/api/pauser/run", { trigger: "ad-pause" });
      runId = r.runId || null;
      if (!runId) {
        // No DB (shouldn't happen in the cloud) — report the response directly.
        const body = render({
          mode: r.mode, rows: r.decisions, totals: r.totals, config: r.config,
          adSets: r.adSets, spared: r.spared, dashboardUrl, armed: r.armed,
          when: new Date().toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }),
        });
        console.log(has("--json") ? JSON.stringify(r, null, 2) : body);
        return;
      }
    }

    // Two calls, deliberately. Unscoped, /api/pauser/history returns only
    // EXECUTED decisions across all runs — so a dry-run sweep looks empty. Get
    // the run list first, then re-fetch scoped by run id, which returns every
    // decision for that sweep whether it executed or not.
    const runs = appGet("/api/pauser/history").runs || [];
    if (!runs.length) {
      console.log("No pause sweeps have run yet.");
      return;
    }
    const run = runId ? runs.find((r) => String(r.id) === String(runId)) || runs[0] : runs[0];
    const h = appGet(`/api/pauser/history?runId=${encodeURIComponent(run.id)}`);
    const rows = h.decisions || [];

    if (has("--json")) {
      console.log(JSON.stringify({ run, decisions: rows, config: h.config }, null, 2));
      return;
    }

    console.log(
      render({
        mode: run.mode,
        rows,
        totals: run.totals || {},
        config: h.config || {},
        adSets: [],            // not persisted per run; the dashboard shows current state
        spared: [],            // ditto — counted in totals.sparedByGuardrail
        dashboardUrl,
        armed: run.mode === "live",
        when: new Date(run.started_at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }),
      })
    );
    const t = run.totals || {};
    if (t.incompleteHistory) console.log(`Kept ${t.incompleteHistory} ads because their conversion history may be incomplete.`);
    if (t.sparedByGuardrail) {
      console.log(`\n**${t.sparedByGuardrail} protected by guardrails** (conversions, missing history, new ads or the last ad in a set).`);
    }
  } catch (e) {
    console.error(`Report failed: ${e.message}`);
    process.exit(3);
  }
}

main();
