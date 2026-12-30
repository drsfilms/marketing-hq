import { destroyDb } from "../db/index";
import { migrate } from "../db/migrate";
import { cmsRefreshShouldFail } from "../seo/refresh";
import { runSeoRefresh } from "../seo/refresh-loop";
import { messageOf, recoverRuns } from "../seo/runs";
import { loadSettings, missingSettings } from "../seo/settings";

// The job seo-refresh in app.json. The setting refresh.mode says whether it only checks or also rewrites.
async function main(): Promise<void> {
  await migrate();
  await recoverRuns();
  const settings = await loadSettings();
  if (settings.refresh.mode === "off") return console.log("The refresh is off in Settings.");
  if (missingSettings(settings).length) return console.log("Nothing to check yet: Settings is not filled in.");
  const result = await runSeoRefresh();
  console.log(`Checked ${result.batch} of ${result.published} articles on the site, rewrote ${result.written}.`);
  if (cmsRefreshShouldFail(result.cmsWrites, result.cmsFailures)) throw new Error(`The CMS refused all ${result.cmsFailures} changes.`);
}

main().catch((error) => { console.error(messageOf(error)); process.exitCode = 1; }).finally(destroyDb);
