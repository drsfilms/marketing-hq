import { parseArgs } from "node:util";
import { Services } from "@app/core/services";
import { destroyDb, getDb } from "@app/core";
import { syncDealCompetitors } from "@app/core/tam/crm-deals";
import { syncIntegrationGaps } from "@app/core/tam/integration-gaps";
import { syncCallIntel } from "@app/core/tam/call-intel";
import { aeConfig, syncCrmLifecycle } from "@app/core/tam/crm-lifecycle";
import { checkChampions } from "@app/core/tam/money-titles";
import { refreshWhyNow } from "@app/core/tam/priority";
import { syncHubspotNames } from "@app/core/tam/names";
import { syncSignups } from "@app/core/tam/signups";
import { syncHubspot, hubspotSyncState } from "@app/core/tam/hubspot-sync";
import { hubspotSynced } from "@app/core/tam/hubspot";
import { connected } from "@app/client/hubspot";

// Reads HubSpot (HUBSPOT_TOKEN, free, never writes to it) into the hs_* tables, then works from those: lifecycle stage,
// last contacted and company owner → accounts, then each deal's competitor_used → competitor tech + win-back state.
//   npm run crm                                          also the scheduled crm-daily job
//   npm run crm -- --only sync                           only read HubSpot; the first time, this alone can take a while
//   npm run crm -- --ae-teams 111111,222222              which HubSpot teams count as AEs (then syncs)
//   npm run crm -- --ae-include 123 --ae-exclude 456     single owners in/out of the AE list (then syncs)
// Then call intel from recorded-call notes + deal / contact "how heard" summaries (model reads, $2/run, $15/month cap) and the
// monthly re-check of customer buyer-side contacts who moved company (a paid people lookup, a few cents a month).
//   npm run crm -- --only calls --all-notes --max-usd 8   backfill every recorded-call note, not just the last 21 days
//   npm run crm -- --only calls --limit 25                 sample run
//   npm run crm -- --only calls --all-notes --sources lost_deal --limit 25   sample of the real-lost-reason read
//   --month-cap 40                                         raise the $15/month call-intel cap for one run (only with an admin's OK)
//   npm run crm -- --only champions
//   npm run crm -- --only signups [--dry-run]           free sign-ups + what the product wrote on them (HubSpot)
//   npm run crm -- --only names                         HubSpot names for accounts whose sheet name is a tagline
//   npm run crm -- --only lifecycle                     stage, owner, last contacted only (the hourly crm-hourly job)
// Integration gaps (free) run after the deal sync and again after call intel; `npm run crm -- --only gaps` runs just that.
//
// Before the steps, HubSpot is read again: everything for a whole run, owners and changed companies for `--only lifecycle`.
// Any other single step works from what is stored; `--sync daily`, `--sync hourly` or `--sync none` says otherwise.
const { values } = parseArgs({ options: {
  "ae-teams": { type: "string" }, "ae-include": { type: "string" }, "ae-exclude": { type: "string" },
  only: { type: "string" }, "stale-days": { type: "string" }, "all-notes": { type: "boolean", default: false }, "max-usd": { type: "string" }, limit: { type: "string" },
  sources: { type: "string" }, "month-cap": { type: "string" }, sync: { type: "string" }, "dry-run": { type: "boolean", default: false },
} });
const db = getDb();
const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
const list = (v?: string) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
try {
  if (values["ae-teams"] || values["ae-include"] || values["ae-exclude"]) {
    const cur = await aeConfig(db);
    const next = {
      teams: values["ae-teams"] ? list(values["ae-teams"]) : cur.teams,
      include: values["ae-include"] ? list(values["ae-include"]) : cur.include,
      exclude: values["ae-exclude"] ? list(values["ae-exclude"]) : cur.exclude,
    };
    const value = JSON.stringify(next);
    await db.insertInto("app_settings").values({ key: "crm_ae", value }).onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: new Date() })).execute();
    log(`AE config: ${value}`);
  }
  const services = new Services();
  const only = values.only;

  const mode = values.sync ?? (!only || only === "sync" ? "daily" : only === "lifecycle" ? "hourly" : "none");
  if (!["daily", "hourly", "none"].includes(mode)) throw new Error("--sync is daily, hourly or none");
  if (!connected()) log("HubSpot is not connected (HUBSPOT_TOKEN is not set), so it is not read");
  else if (only !== "why_now" && (mode !== "none" || !(await hubspotSynced(db)))) {
    const report = await syncHubspot(db, { mode: mode === "hourly" ? "hourly" : "daily", log });
    console.log(JSON.stringify(report, null, 2));
    if (report.failed.length) process.exitCode = 1; // the steps still run on what is stored
    const teams = Object.entries((await hubspotSyncState(db)).teams ?? {});
    if (!only && teams.length && !(await aeConfig(db)).teams.length) log(`no AE team is chosen (--ae-teams). HubSpot teams: ${teams.map(([id, name]) => `${id} = ${name}`).join(", ")}`);
  }
  const hubspot = await hubspotSynced(db); // without HubSpot data only the why-now score is left to do
  if (only && !["sync", "why_now"].includes(only) && !hubspot) {
    // The hourly job of an app without HubSpot has nothing to do, which was said above and is no failure.
    if (connected()) throw new Error("nothing has been read from HubSpot yet");
  } else {
    await steps(hubspot, only, services);
  }
} finally {
  await destroyDb();
}

async function steps(hubspot: boolean, only: string | undefined, services: Services): Promise<void> {
  if (!only && hubspot) {
    console.log(JSON.stringify(await syncCrmLifecycle(db, { log }), null, 2));
    console.log(JSON.stringify(await syncDealCompetitors(db, { log }), null, 2));
    console.log(JSON.stringify(await syncIntegrationGaps(db, { log }), null, 2)); // free; deal field + lost reasons
    console.log(JSON.stringify(await syncHubspotNames(db, { log }), null, 2)); // free; readable names
    // Free sign-ups + what the product wrote on them; free. Never fails the job.
    console.log(JSON.stringify(await syncSignups(db, { log }).catch((e) => ({ signupsFailed: (e as Error).message })), null, 2));
  }
  if (only === "signups") console.log(JSON.stringify(await syncSignups(db, { log, dryRun: values["dry-run"] }), null, 2));
  if (only === "names") console.log(JSON.stringify(await syncHubspotNames(db, { log }), null, 2));
  if ((!only && hubspot) || only === "calls") {
    const r = await syncCallIntel(db, {
      sinceDays: values["all-notes"] ? null : 21, maxUsd: values["max-usd"] ? Number(values["max-usd"]) : undefined, limit: values.limit ? Number(values.limit) : undefined, log,
      sources: values.sources ? list(values.sources) : undefined, monthCapUsd: values["month-cap"] ? Number(values["month-cap"]) : undefined,
    });
    console.log(JSON.stringify(r, null, 2));
    console.log(JSON.stringify(await syncIntegrationGaps(db, { log }), null, 2)); // again: call intel just wrote new lost reasons
  }
  // Hourly in business hours (crm-hourly): an AE claiming an account in HubSpot drops it from /top within about an
  // hour, not the next morning. Lifecycle, owner and last-contacted only; free.
  if (only === "lifecycle") console.log(JSON.stringify(await syncCrmLifecycle(db, { log }), null, 2));
  if (only === "gaps") console.log(JSON.stringify(await syncIntegrationGaps(db, { log }), null, 2));
  if ((!only && hubspot) || only === "champions") console.log(JSON.stringify(await checkChampions(db, services, { log, staleDays: values["stale-days"] ? Number(values["stale-days"]) : undefined }), null, 2));
  // Stored why-now score for the why_now sort and /top; `npm run crm -- --only why_now` runs just this.
  if (!only || only === "why_now") console.log(JSON.stringify(await refreshWhyNow(db, { log }), null, 2));
}
