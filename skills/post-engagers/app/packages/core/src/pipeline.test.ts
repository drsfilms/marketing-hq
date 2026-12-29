// The whole pipeline against a fake Monid: post → people → profiles → emails, and a tracked profile. Offline.
// The answers have the shape a paid run returned on 2026-12-29, with invented people. Not seen for real yet:
// /linkedin.profile_posts_full, /person/work-email, /verify-email and a profile that does not exist.
import assert from "node:assert/strict";
import { timing } from "@app/client";
import { resetCoreEnvCache } from "./config.ts";
import { migrate } from "./db/migrate.ts";
import { handleApi } from "./api.ts";
import { pool } from "./store.ts";
import { claim, runJob } from "./worker.ts";
import { checkProfile, type TrackedProfile } from "./tracker.ts";

process.env.PGLITE_DIR = "memory";
process.env.DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:1/must-not-connect";
resetCoreEnvCache();
timing.second = 0;

const POST = "7488547667665530882";
const actor = (id: string, name: string) => ({ id, name, position: "CEO", linkedinUrl: `https://www.linkedin.com/in/${id}` });
const profile = (first: string, last: string, company: string) => ({
  id: "other-format", firstName: first, lastName: last, url: `https://www.linkedin.com/in/${first.toLowerCase()}`,
  currentPosition: [{ position: "CEO", companyName: company }], websites: null,
});
type Input = { body?: Record<string, any>; queryParams?: Record<string, any> };
const calls: Array<{ endpoint: string; input: Input; maxCost: number; key: string }> = [];
const tooDear: string[] = [];
let walletEmpty = false;
let down = ""; // a source that answers 503

// endpoint → [output, cost]. A number instead of an output is a provider status.
const answers: Record<string, (i: Input) => [unknown, number]> = {
  "/linkedin.post_reactions": () => [{ data: { items: [
    { actor: actor("ACoA1", "Ada"), reactionType: "LIKE" }, { actor: actor("ACoA2", "Bob"), reactionType: "PRAISE" },
    { actor: actor("ACoA4", "Gone"), reactionType: "LIKE" },
    { actor: { id: "9", name: "Acme", linkedinUrl: "https://www.linkedin.com/company/acme" }, reactionType: "LIKE" },
  ] } }, 0.00386],
  "/linkedin.post_comments": () => [{ data: { items: [{ actor: actor("ACoA3", "Cy"), commentary: "great", url: "https://www.linkedin.com/c" }] } }, 0.00223],
  "/linkedin.profile": ({ body }) => {
    const id = String(body?.url).split("/in/")[1];
    if (id === "ACoA4") return [404, 0];
    return [{ data: { ACoA1: profile("Ada", "Lovelace", "Analytical Engines"), ACoA2: profile("Bob", "Ross", "Happy Trees"), ACoA3: profile("Cy", "Young", "") }[id] }, 0.0015];
  },
  "/find-email/person": ({ body }) => (body?.first_name === "Ada" ? [{ email_status: "valid", valid_email: "ada@engines.com", person_company_name: "Analytical Engines, Ltd." }, 0.0195] : [{ email_status: "not_found", valid_email: null }, 0]),
  "/email-finder": ({ queryParams }) => (queryParams?.domain === "trees.com" ? [{ data: { email: "bob@trees.com" } }, 0.0245] : [{ data: { email: null } }, 0]),
  "/people/match": ({ queryParams }) => (queryParams?.first_name === "Bob"
    ? [{ person: { email: null, email_status: "unavailable", linkedin_url: "http://www.linkedin.com/in/bob", organization: { name: "Happy Trees", primary_domain: "trees.com", estimated_num_employees: 12 } } }, 0.026] : [{ person: null }, 0]),
  "/person/work-email": () => [404, 0],
  "/verify-email": () => [{ email_status: "valid" }, 0.0039],
  "/linkedin.profile_posts_full": ({ body }) => [{ data: {
    items: body?.cursor
      ? [{ id: "7300000000000000003", url: "https://www.linkedin.com/feed/update/urn:li:activity:7300000000000000003/", createdUtc: Date.now() / 1000 - 40 * 86400, author: { handle: "ada" } }]
      : [
        { id: "7300000000000000001", url: "https://www.linkedin.com/posts/ada_x-ugcPost-7300000000000000001-ab", text: "one", createdUtc: Date.now() / 1000 - 2 * 86400, author: { handle: "ada", name: "Ada L" }, engagement: { reactions: 5, comments: 1 } },
        { id: "7300000000000000002", url: "https://www.linkedin.com/posts/ada_y-activity-7300000000000000002-ab", createdUtc: Date.now() / 1000 - 3600, author: { handle: "ada" } },
        { id: "7300000000000000009", url: "https://www.linkedin.com/posts/eve_z-activity-7300000000000000009-ab", createdUtc: Date.now() / 1000 - 2 * 86400, author: { handle: "eve" } },
      ],
    nextCursor: body?.cursor ? null : "c2",
  } }, 0.005],
};

globalThis.fetch = (async (url: string, init: RequestInit) => {
  assert.equal(url, "https://api.monid.ai/v1/run");
  const { endpoint, input, maxCost } = JSON.parse(String(init.body));
  if (walletEmpty && endpoint === "/people/match") return Response.json({ errorCode: "INSUFFICIENT_BALANCE", message: "empty" }, { status: 402 });
  calls.push({ endpoint, input, maxCost, key: (init.headers as Record<string, string>)["idempotency-key"] });
  const [output, usd] = down && input.body?.route === down ? [503, 0] : answers[endpoint](input);
  if (usd > maxCost) tooDear.push(endpoint);
  const status = typeof output === "number" ? output : 200;
  return Response.json({ runId: `r${calls.length}`, status: "COMPLETED", output: status === 200 ? output : null, providerResponse: { httpStatus: status }, cost: { value: usd } });
}) as typeof fetch;

const api = async (method: string, path: string, body?: unknown) => {
  const r = await handleApi(method, new URL(`https://app.example.com${path}`), body);
  return { status: r.status, body: r.headers.get("content-type")?.includes("json") ? await r.json() : await r.text() };
};
const routes = (endpoint: string) => calls.filter((c) => c.endpoint === endpoint).map((c) => c.input.body?.route);
const count = (endpoint: string) => calls.filter((c) => c.endpoint === endpoint).length;

await migrate();
assert.deepEqual((await api("GET", "/api/busy")).body, { busy: false });

// The cheap LinkedIn source is down, so the next ones step in. The wallet runs empty while emails are looked up: the job stops, what was spent is recorded, nobody is marked done.
const quiet = [console.warn, console.error];
console.warn = console.error = () => {};
walletEmpty = true;
down = "fetchin";
const added = await api("POST", "/api/jobs", { url: `https://www.linkedin.com/feed/update/urn:li:activity:${POST}/`, maxProfiles: 5000 });
assert.equal(added.status, 201);
assert.equal(added.body.maxProfiles, 200);
assert.equal(added.body.maxUsd, 8.02);
assert.deepEqual((await api("GET", "/api/busy")).body, { busy: true });
await runJob((await claim())!);
let job = (await api("GET", `/api/jobs/${added.body.id}`)).body;
[console.warn, console.error] = quiet;
assert.equal(job.status, "failed");
assert.match(job.error, /empty/);
assert.ok(Math.abs(job.usd - (0.00386 + 0.00223 + 3 * 0.0015 + 0.0195)) < 1e-9, String(job.usd));
assert.deepEqual((await api("GET", "/api/busy")).body, { busy: false });

// A retry carries on at the emails and does not pay for the people again.
walletEmpty = false;
await api("POST", `/api/jobs/${job.id}/retry`);
await runJob((await claim())!);
job = (await api("GET", `/api/jobs/${job.id}`)).body;
assert.equal(job.status, "done");
assert.deepEqual(routes("/linkedin.post_reactions"), ["fetchin", "harvestapi"]);
assert.deepEqual(routes("/linkedin.post_comments"), ["fetchin", "backchannel"]);
assert.equal(count("/linkedin.profile"), 5); // a cheap source's "not found" is checked once more
assert.deepEqual([job.engagements, job.uniquePeople, job.profiles, job.emails, job.verified], [5, 4, 3, 2, 2]);

const people = Object.fromEntries((await api("GET", `/api/jobs/${job.id}/people`)).body.map((p: any) => [p.urn, p]));
assert.equal(people.ACoA1.email, "ada@engines.com");
assert.equal(people.ACoA1.emailSource, "anymailfinder");
assert.equal(people.ACoA1.companyDomain, "engines.com");
assert.equal(people.ACoA2.email, "bob@trees.com"); // Apollo knew only the domain, Hunter got it from there
assert.equal(people.ACoA2.companyDomain, "trees.com");
assert.equal(count("/email-finder"), 1); // never without a domain
assert.equal(people.ACoA2.companySize, "12");
assert.equal(people.ACoA3.comment, "great");
assert.equal(people.ACoA3.email, "");
assert.equal(people.ACoA4.profiled, false);
assert.match((await api("GET", `/api/jobs/${job.id}/export.csv`)).body, /ada@engines\.com/);

// Every call has its own key and costs no more than its limit.
assert.deepEqual(tooDear, []);
assert.equal(new Set(calls.map((c) => c.key)).size, calls.length);

// A job stops at its spending limit, and a retry gets a new one.
down = "";
const poor = (await api("POST", "/api/jobs", { url: "https://www.linkedin.com/feed/update/urn:li:activity:7488547667665530999/", maxUsd: 0.004 })).body;
assert.equal((await api("POST", "/api/jobs", { url: "https://www.linkedin.com/feed/update/urn:li:activity:7488547667665530998/", maxUsd: "lots" })).status, 400);
console.error = () => {};
await runJob((await claim())!);
console.error = quiet[1];
const stopped = (await api("GET", `/api/jobs/${poor.id}`)).body;
assert.deepEqual([stopped.status, stopped.stage], ["failed", "comments"]);
assert.match(stopped.error, /spending limit of \$0\.00/);
const more = (await api("POST", `/api/jobs/${poor.id}/retry`, { maxUsd: 1 })).body;
assert.ok(Math.abs(more.maxUsd - (stopped.usd + 1)) < 1e-9);
await runJob((await claim())!);
assert.equal((await api("GET", `/api/jobs/${poor.id}`)).body.status, "done");

// A tracked profile: old enough posts are queued, new ones wait, other authors are skipped.
const { rows: [tp] } = await pool.query<TrackedProfile>("INSERT INTO tracked_profiles (username, backfill_days, max_profiles) VALUES ('ada', 7, 25) RETURNING *");
assert.deepEqual(await checkProfile(tp), { username: "ada", posts: 2, queued: 1, usd: 0.01 });
const tracked = (await api("GET", "/api/tracked")).body[0];
assert.deepEqual([tracked.name, tracked.lastError], ["Ada L", null]);

// A changed answer fails loudly instead of looking like an empty post.
answers["/linkedin.profile_posts_full"] = () => [{ data: { posts: [] } }, 0.005];
assert.match(String((await checkProfile({ ...tp, id: tp.id })).error), /without data\.items/);

const stats = (await api("GET", "/api/stats")).body;
assert.match(stats.agentPrompt, /https:\/\/app\.example\.com\/api\/jobs/);
await pool.end();
console.log("pipeline ok");
