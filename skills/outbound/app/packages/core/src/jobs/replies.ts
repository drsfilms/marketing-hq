import { destroyDb } from "../db/index";
import { migrate } from "../db/migrate";
import { checkInbox } from "../outbound/inbox";
import { CheckRunning, messageOf, recoverRuns } from "../outbound/runs";

// The job outbound-replies in app.json. While every campaign is off it asks nobody and costs nothing.
async function main(): Promise<void> {
  await migrate();
  await recoverRuns();
  const result = await checkInbox();
  if (!result) return console.log("No campaign is set to draft or send.");
  const { handled, sent, drafts, escalated, failed, problems, note } = result;
  console.log(`Threads: ${handled}. Sent: ${sent}. Drafts: ${drafts}. For a person: ${escalated}. Failed: ${failed}.${note ? ` ${note}` : ""}`);
  if (problems.length) { console.error(problems.join("\n")); process.exitCode = 1; }
}

main().catch((error) => {
  if (error instanceof CheckRunning) return console.log(error.message);
  console.error(messageOf(error));
  process.exitCode = 1;
}).finally(destroyDb);
