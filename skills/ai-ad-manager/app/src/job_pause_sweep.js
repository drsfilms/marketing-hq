"use strict";

// Sync Meta and record the sweep. The report tool reads the saved decisions.

const pauser = require("./pauser");
const db = require("./db");

async function main() {
  await require("./config_store").refresh(true);
  await require("./sync").prepare("meta");
  const trigger = process.env.PAUSE_SWEEP_TRIGGER || "cron";
  const cfg = pauser.config();
  console.log(
    `[pause-sweep] starting · trigger=${trigger} PAUSER_LIVE=${cfg.live} ` +
      `cap=${cfg.activeCap} maxPerRun=${cfg.maxPausesPerRun} db=${db.enabled()}`
  );

  let runRow = null;
  if (db.enabled()) {
    runRow = await db.startPauseRun({
      trigger,
      mode: cfg.live ? "live" : "dry-run",
      config: cfg,
    });
  }

  let result;
  try {
    result = await pauser.run({ actor: `pause-sweep:${trigger}` });
  } catch (err) {
    console.error(`[pause-sweep] evaluation failed: ${err.message}`);
    if (runRow) await db.finishPauseRun(runRow.id, { error: err.message });
    process.exitCode = 1;
    return;
  }

  const t = result.totals;
  console.log(
    `[pause-sweep] mode=${result.mode} active=${t.activeAds} proposed=${t.proposed} ` +
      `executed=${result.executed} skipped=${result.skipped} failed=${result.failed} ` +
      `deferred=${t.deferred} spared=${t.sparedByGuardrail} freed14d=$${t.spendFreed14}`
  );
  if (t.dataStale) console.log(`[pause-sweep] HELD: ${t.dataStale}`);
  for (const d of result.decisions) {
    console.log(
      `  [${d.rule}] ${d.adName || d.adId} (${d.adSetName}) — ` +
        `${d.executed ? "PAUSED" : d.error ? `ERROR ${d.error}` : d.skipped || "not armed"}`
    );
  }

  if (runRow) {
    try {
      await db.recordPauseDecisions(runRow.id, result.decisions);
    } catch (e) {
      console.error(`[pause-sweep] failed to record decisions: ${e.message}`);
    }
  }

  if (runRow) {
    await db.finishPauseRun(runRow.id, {
      mode: result.mode,
      totals: t,
      executed: result.executed,
      failed: result.failed,
      skipped: result.skipped,
      error: null,
    });
    console.log(`[pause-sweep] run ${runRow.id} recorded — /ad-pause will report it`);
  }
  console.log("[pause-sweep] done");
}

if (require.main === module) require("./migrate").migrate()
  .then(() => require("./database").exclusive("pause",main))
  .then(() => process.exit(process.exitCode || 0))
  .catch((err) => {
    console.error("[pause-sweep] fatal:", err.message);
    process.exit(1);
  });
