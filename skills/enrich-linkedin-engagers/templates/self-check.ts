import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { destroyDb, getDb, projectRoot } from "@app/core";
import { listEngagers, replaceEngagers } from "@app/core/linkedin-engagers";
import {
  BudgetError,
  dedupeEngagers,
  extractPosts,
  fixtureToolRunner,
  influencersFile,
  isUrnUrl,
  MATCH_TOOL,
  POSTS_TOOL,
  readVerifierResult,
  runLinkedinEngagersJob,
  selectDailyPosts,
  type ToolRunner,
} from "@app/core/linkedin-engagers-pipeline";

// Copy to packages/jobs/src/linkedin-engagers-self-check.ts.
// Proves the daily job path without paid tool calls: post window, dedupe,
// URN skip, company skip, Apollo match, Hunter statuses, a transactional
// replace, and what is kept when the money limit stops a run. Writes synthetic
// rows (Ada Fixture, Grace Fixture) into whichever database DATABASE_URL
// points at.

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertPathResolution(): void {
  const previous = process.cwd();
  const jobsDir = join(projectRoot(), "packages", "jobs");
  process.chdir(jobsDir);
  try {
    const file = influencersFile();
    assert(
      file.endsWith(`${sep}linkedin-engagers${sep}influencers.txt`),
      `unexpected influencers path ${file}`,
    );
    assert(
      !file.includes(`${sep}packages${sep}jobs${sep}`),
      `influencers file resolved inside packages/jobs: ${file}`,
    );
  } finally {
    process.chdir(previous);
  }
}

async function assertPipeline(now: Date): Promise<number> {
  const calls: string[] = [];
  const tools = fixtureToolRunner(now);
  const wrapped: ToolRunner = {
    run: async (tool, input, options) => {
      calls.push(`${tool} ${JSON.stringify(input)}`);
      return tools.run(tool, input, options);
    },
  };
  const posts = extractPosts(await tools.run(POSTS_TOOL, {}));
  const daily = selectDailyPosts(posts, now);
  assert(posts.length === 4, `expected 4 fixture posts, got ${posts.length}`);
  assert(posts.some((post) => post.groupPost), "fixture group post was dropped");
  assert(
    daily.length === 1 && daily[0]?.activityId === "1001",
    `daily window kept ${daily.map((post) => post.activityId).join(",")}`,
  );
  const deduped = dedupeEngagers([
    {
      linkedinUrl: "https://www.linkedin.com/in/Ada-Fixture/",
      engagementType: "reaction",
    },
    {
      linkedinUrl: "https://www.linkedin.com/in/ada-fixture",
      engagementType: "comment",
      commentText: "hi",
    },
  ]);
  assert(
    deduped.length === 1 && deduped[0]?.engagementType === "comment",
    "comment should win over reaction",
  );
  assert(isUrnUrl("https://www.linkedin.com/in/ACoFIXTURE"), "URN URL not detected");

  const directory = mkdtempSync(join(tmpdir(), "engagers-"));
  const influencersPath = join(directory, "influencers.txt");
  writeFileSync(influencersPath, "fixture-influencer\n");
  const result = await runLinkedinEngagersJob({
    tools: wrapped,
    influencersPath,
    now,
  });
  const run = result.runs[0];
  assert(run?.status === "succeeded", `run failed: ${run?.lastError ?? "missing"}`);
  assert(run.engagers === 3, `engagers ${run.engagers}`);
  assert(run.emails === 1, `emails ${run.emails}`);
  assert(run.verified === 1, `verified ${run.verified}`);
  assert(run.notFound === 1, `notFound ${run.notFound}`);
  assert(run.skippedUrn === 1, `skippedUrn ${run.skippedUrn}`);
  assert(run.excluded === 0, `excluded ${run.excluded}`);
  assert(
    calls.some((call) => call.includes("post_comments") && call.includes("1001")),
    "comments were not scraped for the in-window post",
  );
  assert(
    !calls.some((call) => call.includes("1002") || call.includes("1003") || call.includes("1004")),
    `scraped a post outside the daily window: ${calls.join("\n")}`,
  );
  assert(
    calls.filter((call) => call.startsWith(MATCH_TOOL)).length === 2,
    "Apollo should be asked once per person with a real profile URL",
  );

  const people = await listEngagers(run.runId);
  const ada = people.find((person) => person.linkedinUrl.includes("ada-fixture"));
  assert(ada, "Ada Fixture was not stored");
  assert(ada.engagementType === "comment", "Ada should keep the comment");
  assert(ada.email === "ada.fixture@example.com", `Ada email ${ada.email}`);
  assert(ada.verificationResult === "ok", `Ada result ${ada.verificationResult}`);
  assert(ada.company === "Fixture Labs", `Ada company ${ada.company}`);
  const grace = people.find((person) =>
    person.linkedinUrl.includes("grace-fixture"),
  );
  assert(grace, "Grace Fixture was not stored");
  assert(grace.emailStatus === "not_found", "Grace should be not_found");
  const urn = people.find((person) => person.excludedReason === "skipped_urn");
  assert(urn?.fullName === "Urn Fixture", "URN profile was not stored");
  return run.runId;
}

async function assertReplaceRollsBack(runId: number): Promise<void> {
  let threw = false;
  try {
    await replaceEngagers(runId, [
      {
        linkedinUrl: "https://www.linkedin.com/in/dup-fixture",
        engagementType: "comment",
      },
      {
        linkedinUrl: "https://www.linkedin.com/in/dup-fixture",
        engagementType: "reaction",
      },
    ]);
  } catch {
    threw = true;
  }
  assert(threw, "duplicate insert should fail");
  const people = await listEngagers(runId);
  const ada = people.find((person) => person.email === "ada.fixture@example.com");
  assert(
    ada !== undefined,
    "failed save erased contacts; replaceEngagers is not transactional",
  );
  assert(people.length === 3, `expected the original 3 people, found ${people.length}`);
}

function assertVerifierStatuses(): void {
  const read = (status: string) => readVerifierResult({ data: { status } });
  assert(read("valid") === "ok", "valid should be ok");
  assert(read("accept_all") === "catch_all", "accept_all should be catch_all");
  assert(read("webmail") === "webmail", "webmail should stay webmail");
  assert(readVerifierResult({}) === "unknown", "no status should be unknown");
}

/** The limit is hit after Ada's email was paid for: the run fails, Ada and her email stay. */
async function assertBudgetStopKeepsPeople(now: Date): Promise<void> {
  const fixture = fixtureToolRunner(now);
  let matches = 0;
  const directory = mkdtempSync(join(tmpdir(), "engagers-"));
  const influencersPath = join(directory, "influencers.txt");
  writeFileSync(influencersPath, "fixture-influencer\n");
  const result = await runLinkedinEngagersJob({
    tools: {
      run: async (tool, input, options) => {
        if (tool === MATCH_TOOL && ++matches > 1) throw new BudgetError("limit");
        return fixture.run(tool, input, options);
      },
    },
    influencersPath,
    now,
  });
  const run = result.runs[0];
  assert(run?.status === "failed", "a run stopped by the limit should be failed");
  assert(matches === 2, "the run went on after the limit");
  const people = await listEngagers(run.runId);
  assert(people.length === 3, `expected 3 people kept, found ${people.length}`);
  assert(
    people.some((person) => person.email === "ada.fixture@example.com"),
    "the email found before the limit was lost",
  );
  await getDb()
    .deleteFrom("linkedin_engager_runs")
    .where("id", "=", run.runId)
    .execute();
}

async function cleanup(): Promise<void> {
  const db = getDb();
  await db
    .deleteFrom("linkedin_engager_runs")
    .where("source_url", "=", "https://www.linkedin.com/in/fixture-influencer")
    .execute();
}

async function main(): Promise<void> {
  assertPathResolution();
  const now = new Date();
  await cleanup();
  const runId = await assertPipeline(now);
  await assertReplaceRollsBack(runId);
  assertVerifierStatuses();
  await assertBudgetStopKeepsPeople(now);
  console.log(JSON.stringify({ ok: true, runId }));
  await destroyDb();
}

main().catch(async (error: unknown) => {
  console.error(error);
  await destroyDb();
  process.exit(1);
});
