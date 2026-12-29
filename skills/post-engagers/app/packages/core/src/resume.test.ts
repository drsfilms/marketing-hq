import assert from "node:assert/strict";
import { migrate } from "./db/migrate.ts";
import * as db from "./store.ts";
import { CallError, forgetHealth, timing } from "@app/client";
import { planProfileBatches, applyProfileBatch } from "./worker.ts";
import { enrichPeople } from "./enrich.ts";
import { Budget, confirmedMiss, pool as lanes, tool, ToolTransientError, STEPS } from "./tools.ts";
import { claimDueProfile, fetchSince, queueSavedPosts, type TrackedProfile } from "./tracker.ts";
import { resetCoreEnvCache } from "./config.ts";

// A project .env must not steer this file at a real database. loadLocalEnv()
// would copy DATABASE_URL back in after `env -u`; memory mode has to win.
process.env.PGLITE_DIR = "memory";
process.env.DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:1/post-engagers-test-must-not-connect";
resetCoreEnvCache();

await migrate();
assert.equal(confirmedMiss(new CallError("missing", { providerStatus: 404 })), true);
assert.equal(confirmedMiss(new CallError("no such endpoint", { code: "ENDPOINT_NOT_FOUND" })), false);
assert.equal(confirmedMiss(new CallError("slow", { code: "WAIT_TIMEOUT", retry: true })), false);
assert.equal(confirmedMiss(new Error("vendor 404 not found")), false);
globalThis.fetch = async () => Response.json({ errorCode: "INSUFFICIENT_BALANCE", message: "wallet is empty" }, { status: 402 });
await assert.rejects(() => tool(STEPS.hunter({}), "k", { usd: 0 }), (e) => e instanceof ToolTransientError && e.fatal);
let saved = false;
await assert.rejects(() => enrichPeople(
  [{ urn: "ACoAA1", data: { profileUrl: "https://www.linkedin.com/in/jane" } }],
  "k", { usd: 0 },
  async () => { saved = true; },
), ToolTransientError);
assert.equal(saved, false);

// When the search for an email ends, and which address wins.
const lookup = async (d, answers) => {
  const asked = [];
  globalThis.fetch = async (_, init) => {
    const { endpoint, input } = JSON.parse(init.body);
    asked.push(endpoint);
    const output = endpoint === "/verify-email" ? { email_status: answers.check?.[input.body.email] } : answers[endpoint] ?? { matches: [] };
    if (output === "down") return Response.json({ runId: "r", status: "COMPLETED", output: null, providerResponse: { httpStatus: 503 }, cost: { value: 0 } });
    return Response.json({ runId: "r", status: "COMPLETED", output, cost: { value: 0.01 } });
  };
  let row;
  await enrichPeople([{ urn: "ACoAA1", data: d }], "k", { usd: 0 }, async (_, r) => { row = r; });
  return { ...row, finders: asked.filter((e) => e !== "/verify-email").length, asked };
};
const jane = { firstName: "Jane", lastName: "Doe", company: "Acme, Inc.", profileUrl: "https://www.linkedin.com/in/jane" };
const amf = (email, company) => ({ email_status: "valid", valid_email: email, person_company_name: company });
const apollo = (email, status) => ({ person: { email, email_status: status, linkedin_url: "http://www.linkedin.com/in/jane", organization: { name: "Acme", primary_domain: "acme.com" } } });

// Anymail Finder has checked its own address: no second check, no other provider.
timing.second = 0;
let found = await lookup(jane, { "/find-email/person": amf("jane@acme.com", "Acme") });
assert.deepEqual([found.email, found.verify, found.firmo.companyDomain, found.asked], ["jane@acme.com", "ok", "acme.com", ["/find-email/person"]]);
// An address at her side business loses against one at her employer, and never names the employer's domain.
found = await lookup({ ...jane, lastName: "D." }, {
  "/find-email/person": amf("jane@pottery.com", "Jane's Pottery"), "/people/match": apollo("jdoe@acme.com", "verified"),
  check: { "jdoe@acme.com": "risky" },
});
assert.deepEqual([found.email, found.source, found.verify, found.firmo.companyDomain, found.finders], ["jdoe@acme.com", "apollo", "unknown", "acme.com", 2]);
found = await lookup({ ...jane, lastName: "D." }, {
  "/find-email/person": amf("jane@pottery.com", "Jane's Pottery"), "/people/match": { person: null },
});
assert.deepEqual([found.email, found.firmo.companyDomain], ["jane@pottery.com", ""]);
// Data Legion's address is checked; an invalid one is dropped and the search goes on.
const legion = (email, url) => ({ matches: [{ person: { work_email: email, company_name: "Acme", linkedin_url: url } }] });
const none = { email_status: "not_found", valid_email: null };
found = await lookup(jane, { "/find-email/person": none, "/person/work-email": legion("jane@acme.com", "linkedin.com/in/jane"), check: { "jane@acme.com": "valid" } });
assert.deepEqual([found.email, found.source, found.verify, found.finders], ["jane@acme.com", "datalegion", "ok", 2]);
found = await lookup(jane, { "/find-email/person": none, "/person/work-email": legion("old@acme.com"), "/people/match": apollo("jane@acme.com", "verified"), check: { "old@acme.com": "invalid", "jane@acme.com": "valid" } });
assert.deepEqual([found.email, found.source], ["jane@acme.com", "apollo"]);
found = await lookup(jane, { "/find-email/person": none, "/person/work-email": legion("x@acme.com", "linkedin.com/in/other-jane"), "/people/match": { person: null }, "/email-finder": { data: { email: null } } });
assert.equal(found.email, "");

// A provider that is down is skipped. Only when every one of them is down does the search fail.
const warn = console.warn;
console.warn = () => {};
found = await lookup(jane, { "/find-email/person": "down", "/person/work-email": legion("jane@acme.com"), check: { "jane@acme.com": "valid" } });
assert.deepEqual([found.email, found.source], ["jane@acme.com", "datalegion"]);
assert.match(found.tried.anymailfinder.error, /503/);
await assert.rejects(() => lookup({ ...jane, companySite: "acme.com" }, { "/find-email/person": "down", "/person/work-email": "down", "/people/match": "down", "/email-finder": "down" }), ToolTransientError);
// The spending limit stops the search instead.
await assert.rejects(() => enrichPeople([{ urn: "x", data: jane }], "k", { usd: 0, budget: new Budget(0.01) }, async () => {}), /spending limit/);
forgetHealth();
console.warn = warn;

const person = (urn, comment) => ({
  urn, name: urn, headline: "CEO", profileUrl: `https://www.linkedin.com/in/${urn}`,
  comment, commentUrl: `https://www.linkedin.com/feed/update/${urn}`, reactionType: "LIKE",
});

async function job(postId) {
  return db.insertManualJob(`https://www.linkedin.com/feed/update/urn:li:activity:${postId}/`, postId, 1000);
}

// A repeated scrape page does not double comments, engagements, or credits.
{
  const j = await job("100");
  const row = person("ACoAA100", "nice post");
  const page = { kind: "comment", rows: [row], raw: 1, credits: 0.5, page: 1, total: 1 };
  await db.saveScrapePage(j.id, page);
  await db.saveScrapePage(j.id, page);
  const { rows: [saved] } = await db.pool.query(
    "SELECT engagements, credits, comments_page FROM jobs WHERE id = $1", [j.id]);
  assert.equal(saved.engagements, 1);
  assert.equal(Number(saved.credits), 0.5);
  assert.equal(saved.comments_page, 1);
  const { rows: [jp] } = await db.pool.query("SELECT comment FROM job_people WHERE job_id = $1", [j.id]);
  assert.equal(jp.comment, "nice post");
  await db.saveScrapePage(j.id, { ...page, page: 2, rows: [person("ACoAA100", "and a reply")], total: 2 });
  const { rows: [both] } = await db.pool.query("SELECT comment FROM job_people WHERE job_id = $1", [j.id]);
  assert.equal(both.comment, "nice post\n---\nand a reply");
  await db.saveScrapePage(j.id, { ...page, page: 3, rows: [person("ACoAA100", "nice")], total: 3 });
  const { rows: [shorter] } = await db.pool.query("SELECT comment, (SELECT engagements FROM jobs WHERE id = $1) AS engagements FROM job_people WHERE job_id = $1", [j.id]);
  assert.equal(shorter.comment, "nice post\n---\nand a reply\n---\nnice");
  assert.equal(shorter.engagements, 3);
  await db.saveScrapePage(j.id, { ...page, page: 3, rows: [person("ACoAA100", "nice")], total: 3 });
  const { rows: [replayed] } = await db.pool.query("SELECT comment FROM job_people WHERE job_id = $1", [j.id]);
  assert.equal(replayed.comment, "nice post\n---\nand a reply\n---\nnice");
  const { rows: [again] } = await db.pool.query("SELECT engagements FROM jobs WHERE id = $1", [j.id]);
  assert.equal(again.engagements, 3);
}

// A page that fails to commit leaves no rows and no progress.
{
  const j = await job("101");
  await assert.rejects(() => db.withTx(async (c) => {
    await db.addEngagers(j.id, [person("ACoAA101", "lost")], "comment", c);
    throw new Error("crash");
  }));
  const { rows: people } = await db.pool.query("SELECT 1 FROM job_people WHERE job_id = $1", [j.id]);
  const { rows: [saved] } = await db.pool.query("SELECT comments_page FROM jobs WHERE id = $1", [j.id]);
  assert.equal(people.length, 0);
  assert.equal(saved.comments_page, 0);
}

// Profile batch membership stays put when a restart saved only some of the people.
{
  const j = await job("102");
  await db.saveScrapePage(j.id, {
    kind: "reaction", raw: 3, credits: 1, page: 1, total: 3,
    rows: [person("ACoAA102a"), person("ACoAA102b"), person("ACoAA102c")],
  });
  const first = await planProfileBatches(j);
  assert.equal(first.length, 1);
  assert.deepEqual(first[0].urns, ["ACoAA102a", "ACoAA102b", "ACoAA102c"]);
  await db.pool.query("UPDATE people SET profiled_at = now() WHERE urn = 'ACoAA102a'");
  const second = await planProfileBatches(j);
  assert.equal(second.length, 1);
  assert.equal(second[0].batch_key, first[0].batch_key);
  assert.deepEqual(second[0].urns, first[0].urns);

  const items = [
    { id: "ACoAA102a", firstName: "Ada", lastName: "L", headline: "CEO" },
    { id: "ACoAA102b", firstName: "Bea", lastName: "Lee", headline: "VP" },
  ];
  await applyProfileBatch(j.id, second[0], items, 0.012);
  await applyProfileBatch(j.id, second[0], items, 0.012);
  const { rows: [credits] } = await db.pool.query("SELECT credits FROM jobs WHERE id = $1", [j.id]);
  assert.ok(Math.abs(Number(credits.credits) - (1 + 0.012)) < 1e-6);
  const { rows: [open] } = await db.pool.query(
    "SELECT count(*)::int n FROM profile_batches WHERE job_id = $1 AND NOT done", [j.id]);
  assert.equal(open.n, 0);
  const { rows: [missed] } = await db.pool.query(
    "SELECT profile_failed_at FROM people WHERE urn = 'ACoAA102c'");
  assert.ok(missed.profile_failed_at);
}

// A manual scrape is attached to the tracked profile, and two checks insert one job.
{
  const j = await job("103");
  await db.saveScrapePage(j.id, {
    kind: "reaction", raw: 1, credits: 1, page: 1, total: 1, rows: [person("ACoAA103")],
  });
  const url = j.post_url;
  assert.equal(await db.queueTrackedJob(url, "103", 1000, 7), 0);
  const { rows: [attached] } = await db.pool.query("SELECT tracked_id, source FROM jobs WHERE id = $1", [j.id]);
  assert.equal(attached.tracked_id, 7);
  assert.equal(attached.source, "manual");
  const listed = await db.listPeople(null, { trackedId: 7 });
  assert.ok(listed.some((r) => r.urn === "ACoAA103"));

  const postId = "104";
  const postUrl = `https://www.linkedin.com/feed/update/urn:li:activity:${postId}/`;
  const inserted = await Promise.all([
    db.queueTrackedJob(postUrl, postId, 1000, 8),
    db.queueTrackedJob(postUrl, postId, 1000, 8),
    db.queueTrackedJob(postUrl, postId, 1000, 8),
  ]);
  assert.equal(inserted.reduce((n, x) => n + x, 0), 1);
  const { rows } = await db.pool.query(
    "SELECT tracked_id FROM jobs WHERE post_id = $1 AND status <> 'failed'", [postId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tracked_id, 8);

  await db.pool.query("UPDATE jobs SET status = 'failed' WHERE post_id = $1", [postId]);
  assert.equal(await db.queueTrackedJob(postUrl, postId, 1000, 8), 0);
  const { rows: afterFail } = await db.pool.query("SELECT count(*)::int n FROM jobs WHERE post_id = $1", [postId]);
  assert.equal(afterFail[0].n, 1);
}

// A second manual scrape of a live post is refused. A failed one can be replaced.
{
  await assert.rejects(() => job("100"), (e) => e.statusCode === 409);
  await db.pool.query("UPDATE jobs SET status = 'failed' WHERE post_id = '100'");
  const again = await job("100");
  assert.equal(again.status, "queued");
}

// Finished retry clears profiles and emails and bumps the attempt. A running job does not.
{
  const j = await job("105");
  await db.saveScrapePage(j.id, {
    kind: "reaction", raw: 1, credits: 1, page: 1, total: 1, rows: [person("ACoAA105")],
  });
  await db.pool.query(
    "UPDATE people SET profiled_at = now(), enriched_at = now(), profile_failed_at = now() WHERE urn = 'ACoAA105'");
  await db.pool.query(
    "INSERT INTO profile_batches (job_id, batch_key, urns, done) VALUES ($1, 'old', ARRAY['ACoAA105'], true)",
    [j.id]);
  await db.pool.query("UPDATE jobs SET status = 'done', stage = 'done' WHERE id = $1", [j.id]);
  const refreshed = await db.retryJob(j.id);
  assert.equal(refreshed.status, "queued");
  assert.equal(refreshed.stage, "profiles");
  assert.equal(refreshed.attempt, 2);
  const { rows: [p] } = await db.pool.query(
    "SELECT profiled_at, enriched_at, profile_failed_at FROM people WHERE urn = 'ACoAA105'");
  assert.equal(p.profiled_at, null);
  assert.equal(p.enriched_at, null);
  assert.equal(p.profile_failed_at, null);
  const { rows: batches } = await db.pool.query("SELECT urns FROM profile_batches WHERE job_id = $1 AND NOT done", [j.id]);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].urns, ["ACoAA105"]);

  await db.pool.query("UPDATE jobs SET status = 'running' WHERE id = $1", [j.id]);
  await assert.rejects(() => db.retryJob(j.id), (e) => e.statusCode === 409);
}

// Refresh resets only the capped set. People past the cap keep their saved profile.
{
  const j = await db.insertManualJob("https://www.linkedin.com/feed/update/urn:li:activity:106/", "106", 1);
  await db.saveScrapePage(j.id, {
    kind: "reaction", raw: 2, credits: 1, page: 1, total: 2,
    rows: [person("ACoAA106a"), person("ACoAA106b")],
  });
  await db.pool.query("UPDATE job_people SET commented = true WHERE job_id = $1 AND urn = 'ACoAA106b'", [j.id]);
  await db.pool.query(
    "UPDATE people SET profiled_at = now(), enriched_at = now(), email = 'kept@example.com' WHERE urn IN ('ACoAA106a', 'ACoAA106b')");
  await db.pool.query("UPDATE jobs SET status = 'done', stage = 'done' WHERE id = $1", [j.id]);
  await db.retryJob(j.id);
  const { rows } = await db.pool.query(
    "SELECT urn, profiled_at, enriched_at, email FROM people WHERE urn IN ('ACoAA106a', 'ACoAA106b') ORDER BY urn");
  assert.equal(rows[0].urn, "ACoAA106a");
  assert.ok(rows[0].profiled_at);
  assert.ok(rows[0].enriched_at);
  assert.equal(rows[0].email, "kept@example.com");
  assert.equal(rows[1].urn, "ACoAA106b");
  assert.equal(rows[1].profiled_at, null);
  assert.equal(rows[1].enriched_at, null);
  const planned = await planProfileBatches(j);
  assert.deepEqual(planned.map((b) => b.urns).flat(), ["ACoAA106b"]);
}

// A saved post that is old enough gets a job. A failed post does not get a second one.
{
  const { rows: [tp] } = await db.pool.query<TrackedProfile>(
    `INSERT INTO tracked_profiles (username, backfill_days, max_profiles, created_at)
     VALUES ('ada', 30, 1000, now()) RETURNING *`);
  await db.pool.query(
    `INSERT INTO posts (post_id, tracked_id, url, posted_at) VALUES
      ('201', $1, 'https://www.linkedin.com/feed/update/urn:li:activity:201/', now() - interval '2 days'),
      ('202', $1, 'https://www.linkedin.com/feed/update/urn:li:activity:202/', now() - interval '1 hour')`,
    [tp.id]);
  assert.equal(await queueSavedPosts(tp, 20), 1);
  assert.equal(await queueSavedPosts(tp, 20), 0);
  await db.pool.query("UPDATE jobs SET status = 'failed' WHERE post_id = '201'");
  assert.equal(await queueSavedPosts(tp, 20), 0);
  const { rows: jobs } = await db.pool.query("SELECT post_id, status FROM jobs WHERE post_id IN ('201', '202') ORDER BY post_id");
  assert.deepEqual(jobs.map((r) => r.post_id), ["201"]);
  assert.equal(jobs[0].status, "failed");
}

// After a failure no further lookup starts, and in-flight work finishes first.
{
  let started = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const running = lanes([1, 2, 3, 4], 2, async (n) => {
    started++;
    if (n === 1) throw new Error("lane failed");
    await gate;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(started, 2);
  release();
  await assert.rejects(running, /lane failed/);
  assert.equal(started, 2);
}

// Claiming a profile stamps last_checked_at and leaves the last completed fetch alone.
{
  await db.pool.query("UPDATE tracked_profiles SET last_checked_at = now()");
  const checked = new Date(Date.now() - 48 * 3600_000);
  const fetched = new Date(Date.now() - 2 * 86400_000);
  const { rows: [made] } = await db.pool.query<{ id: number }>(
    `INSERT INTO tracked_profiles (username, backfill_days, max_profiles, last_checked_at, fetched_at)
     VALUES ('grace', 7, 1000, $1, $2) RETURNING id`,
    [checked, fetched]);
  const claimed = await claimDueProfile();
  assert.equal(claimed?.id, made.id);
  assert.ok(claimed?.fetched_at);
  assert.ok(Math.abs(new Date(claimed.fetched_at).getTime() - fetched.getTime()) < 1000);
  assert.ok(new Date(claimed.last_checked_at!).getTime() > checked.getTime());
  const bound = fetchSince(new Date(claimed.created_at), claimed.backfill_days, new Date(claimed.fetched_at), 20);
  assert.ok(Math.abs(bound.getTime() - (fetched.getTime() - 20 * 3600_000)) < 1000);
}

await db.pool.end();
console.log("resume ok");

