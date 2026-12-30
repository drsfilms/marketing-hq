import { destroyDb } from "../db/index";
import { migrate } from "../db/migrate";
import { runDaily } from "../seo/pipeline";
import { checkCms } from "../seo/publish";
import { messageOf, recoverRuns } from "../seo/runs";

// The job seo-publish-daily in app.json.
async function main(): Promise<void> {
  await migrate();
  await recoverRuns();
  await checkCms("drafts").catch((error) => console.error(`Could not look the drafts up in the CMS: ${messageOf(error)}`));
  const { written, failed, reason } = await runDaily();
  console.log(`Written: ${written}. Failed: ${failed}.${reason ? ` ${reason}` : ""}`);
  if (failed) process.exitCode = 1;
}

main().catch((error) => { console.error(messageOf(error)); process.exitCode = 1; }).finally(destroyDb);
