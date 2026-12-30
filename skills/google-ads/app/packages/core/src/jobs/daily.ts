import { destroyDb } from "../db/index";
import { migrate } from "../db/migrate";
import { reviewAccount } from "../google-ads/agent";
import { CheckRunning, messageOf, recoverRuns } from "../google-ads/runs";

async function main() {
  await migrate();
  await recoverRuns();
  const result = await reviewAccount(true);
  console.log(result?.report ?? "Daily review is off.");
}

main().catch((e) => {
  console.error(messageOf(e));
  if (!(e instanceof CheckRunning)) process.exitCode = 1;
}).finally(destroyDb);
