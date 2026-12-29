// Offline tests: template engine + full worker flow on an in-memory PGlite database with a fake
// Monid and a fake AI Gateway. No network, no money.  Run: npm test
import assert from "node:assert/strict";
import { forgetHealth, timing } from "@app/client";

process.env.PGLITE_DIR = "memory";
delete process.env.DATABASE_URL;

const T = await import("./template");
const names = ["Company", "Enrich Company", "Enrich Company 2", "First name"];

// ---- template ----
assert.deepEqual(T.resolveToken("Enrich Company.organization.name", names), { name: "Enrich Company", path: "organization.name" });
assert.deepEqual(T.resolveToken("Enrich Company 2", names), { name: "Enrich Company 2", path: "" });
assert.equal(T.resolveToken("Nope", names), null);
assert.deepEqual(T.deps({ a: "{{Company}} and {{Enrich Company.x}}", b: ["{{First name}}"] }, names).sort(), ["Company", "Enrich Company", "First name"]);
assert.equal(T.getPath({ a: { b: [{ c: 1 }] } }, "a.b.0.c"), 1);
assert.equal(T.getPath({ a: { b: [{ c: 1 }] } }, "a.b[0].c"), 1);
const ctx = new Map([["Company", { display: "Acme", value: null }], ["Enrich Company", { display: "x", value: { organization: { name: "Acme Inc", tags: ["a", "b"] } } }]]);
assert.equal(T.render("Hi {{Company}} / {{Enrich Company.organization.name}}", ctx), "Hi Acme / Acme Inc");
const miss: string[] = []; T.render("{{First name}}", new Map([["First name", { display: "" }]]), miss); assert.deepEqual(miss, ["First name"]);
assert.deepEqual(T.renderDeep({ q: "{{Company}} ceo", tags: "{{Enrich Company.organization.tags}}", empty: "{{Nope}}" }, ctx), { q: "Acme ceo", tags: ["a", "b"] });
assert.equal(T.display({ a: 1, b: "x" }), "a: 1 · b: x");
assert.equal(T.display(["a", "b"]), "a, b");
assert.deepEqual(T.renameTokens({ e: "{{Enrich Company.organization.name}} {{Enrich Company 2}}" }, "Enrich Company", "Org", names), { e: "{{Org.organization.name}} {{Enrich Company 2}}" });
assert.deepEqual(T.parseCsv('a,b\n1,"x, ""y"""\n\n2,\r\n'), [["a", "b"], ["1", 'x, "y"'], ["2", ""]]);
assert.equal(T.toCsv([["a", "b,c"]]), 'a,"b,c"\n');

// ---- formula ----
const R = await import("./runner");
assert.equal(R.runFormula("domainOf({{Company}} + '.com/x')", ctx), "acme.com");
assert.equal(R.runFormula("{{Enrich Company.organization.name}}.toUpperCase()", ctx), "ACME INC");
assert.equal(R.runFormula('{{Company}} === "Acme" ? upper({{Company}}) : ""', ctx), "ACME");
assert.equal(R.runFormula("num('10') * .5", ctx), 5);
assert.equal(R.runFormula(".25 + .25", ctx), 0.5);
assert.equal(R.runFormula('empty({{Nope}}) ? "yes" : "no"', ctx), "yes");
assert.throws(() => R.runFormula("while(true){}", ctx));
process.env.DATABASE_URL = "super-secret-db";
for (const attack of [
  '$.constructor.constructor("return process")().env.DATABASE_URL',
  "process.env.DATABASE_URL",
  "{{Company}}.constructor",
  'constructor.constructor("return process")()',
]) {
  assert.throws(() => R.runFormula(attack, ctx), attack);
  try { R.runFormula(attack, ctx); } catch (e) { assert.equal(String((e as Error).message).includes("super-secret-db"), false); }
}
delete process.env.DATABASE_URL;
assert.equal(R.stableKey("ct-a", "search", "acme"), R.stableKey("ct-a", "search", "acme"));
assert.notEqual(R.stableKey("ct-a", "search", "acme"), R.stableKey("ct-a", "search", "other"));
assert.notEqual(R.stableKey("ct-a", "search", "acme"), R.stableKey("ct-a", "page", "acme"));

// ---- full flow on PGlite with a fake Monid ----
timing.second = 0;
type Call = { endpoint: string; body: Record<string, any>; query: Record<string, any>; maxCost: number; key: string };
const calls: Call[] = [];
const down = new Set<string>(); // endpoints that answer 503
const tooDear: string[] = [];
const count = (endpoint: string) => calls.filter((c) => c.endpoint === endpoint).length;
// endpoint → [output, dollars]. A number instead of an output is the provider's status.
const answers: Record<string, (c: Call) => [unknown, number]> = {
  "/organizations/enrich": ({ query }) => [{ organization: { name: query.domain.split(".")[0].toUpperCase(), primary_domain: query.domain, industry: "software", estimated_num_employees: 42 } }, 0.026],
  "/company/enrich/base": ({ body }) => [{ matches: [{ company: { name: { display: body.domain.split(".")[0] }, domain: body.domain, industry: "software" } }] }, 0.01],
  "/find-email/person": ({ body }) => (body.first_name === "Dan" ? [{ email_status: "valid", valid_email: "dan@acme.com" }, 0.0195] : [{ email_status: "not_found", valid_email: null }, 0]),
  "/person/work-email": () => [404, 0],
  "/email-finder": ({ query }) => [{ data: { email: `${query.first_name.toLowerCase()}@${query.domain}` } }, 0.0245],
  "/people/match": ({ query }) => (query.last_name ? [{ person: { first_name: query.first_name, email: `${query.first_name}.${query.last_name}@${query.domain}`.toLowerCase(), organization: { primary_domain: query.domain } } }, 0.026] : [{ person: null }, 0]),
  "/verify-email": ({ body }) => [{ email_status: String(body.email).startsWith("bob@") ? "risky" : "valid" }, 0.0039],
  "/answer": () => [{ answer: "Rockets", citations: [] }, 0.005],
};
const models: string[] = [];
let modelDown = "";
globalThis.fetch = (async (url: string, init: RequestInit) => {
  const sent = JSON.parse(String(init.body));
  if (String(url).includes("chat/completions")) {
    models.push(sent.model);
    if (sent.model === modelDown) return Response.json({ error: { message: "overloaded" } }, { status: 503 });
    return Response.json({ model: sent.model, choices: [{ message: { content: sent.messages[1].content.includes("formula") ? '{"expr":"upper({{First name}})"}' : "hi there" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 100 } });
  }
  assert.equal(url, "https://api.monid.ai/v1/run");
  const call: Call = { endpoint: sent.endpoint, body: sent.input?.body || {}, query: sent.input?.queryParams || {}, maxCost: sent.maxCost, key: (init.headers as Record<string, string>)["idempotency-key"]! };
  calls.push(call);
  const [output, usd] = down.has(sent.endpoint) || !answers[sent.endpoint] ? [503, 0] as const : answers[sent.endpoint]!(call);
  if (usd > sent.maxCost) tooDear.push(`${sent.endpoint} ${usd} > ${sent.maxCost}`);
  const status = typeof output === "number" ? output : 200;
  return Response.json({ runId: `r${calls.length}`, status: "COMPLETED", output: status === 200 ? output : null, providerResponse: { httpStatus: status }, cost: { value: usd } });
}) as typeof fetch;
const P = await import("./presets");
const db = await import("./tables");
await db.migrate();
const W = await import("./worker");

const t = await db.one("INSERT INTO tables (name) VALUES ('t') RETURNING *");
const ids = await db.insertRows(t.id, [
  { "First name": "Bob", "Last name": "Stone", Website: "https://www.acme.com/about" },
  { "First name": "Ann", "Last name": "Lee", Website: "beta.io" },
  { "First name": "Cy", "Last name": "", Website: "" },
]);
assert.equal(ids.length, 3);
const add = async (name: string, type: string, config: unknown, auto = false) =>
  db.one("INSERT INTO columns (table_id, name, type, config, position, auto_run) VALUES ($1,$2,$3,$4,(SELECT coalesce(max(position),0)+1 FROM columns WHERE table_id=$1),$5) RETURNING *", [t.id, name, type, JSON.stringify(config), auto]);

const dom = await add("Domain", "formula", { expr: "domainOf({{Website}})" }, true);
const org = await add("Company", "enrich", { preset: "apollo_company", inputs: { domain: "{{Domain}}" } }, true);
const ind = await add("Industry", "formula", { expr: "{{Company.industry}}" }, true);
const em = await add("Email", "waterfall", { kind: "email", verify: true, steps: [
  { preset: "anymail_email", inputs: { firstName: "{{First name}}", lastName: "{{Last name}}", domain: "{{Domain}}" } },
  { preset: "hunter_email", inputs: { firstName: "{{First name}}", lastName: "{{Last name}}", domain: "{{Domain}}" } },
  { preset: "apollo_email", inputs: { firstName: "{{First name}}", lastName: "{{Last name}}", domain: "{{Domain}}" } },
] }, false);

// Only Domain is queued directly; Company + Industry follow by cascade (auto-run).
await db.queueCells(dom.id);
await W.drain(20000);
const cell = async (r: string | number, c: number) => db.one("SELECT * FROM cells WHERE row_id = $1 AND column_id = $2", [String(r), c]);
assert.equal((await cell(ids[0], dom.id)).display, "acme.com");
assert.equal((await cell(ids[0], org.id)).display, "ACME");
assert.equal((await cell(ids[0], ind.id)).display, "software");
assert.equal((await cell(ids[2], org.id)).status, "skipped");                 // empty domain → no call, no cost
assert.equal(count("/organizations/enrich"), 2);
assert.equal(await cell(ids[0], em.id), null);                                 // not auto-run → untouched

// Waterfall: Bob → Anymail finds nothing → Hunter's address is a catch-all → keeps going → Apollo's is ok. Ann stops at Hunter.
await db.queueCells(em.id);
await W.drain(20000);
const bob = await cell(ids[0], em.id);
assert.equal(bob.display, "bob.stone@acme.com");
assert.equal(bob.value.verify, "ok");
assert.equal(bob.value.source, "apollo_email");
assert.ok(Math.abs(Number(bob.usd) - (0.0245 + 0.0039 + 0.026 + 0.0039)) < 1e-6, `bob cost ${bob.usd}`);
const ann = await cell(ids[1], em.id);
assert.equal(ann.display, "ann@beta.io");
assert.equal(ann.value.source, "hunter_email");
assert.equal((await cell(ids[2], em.id)).status, "skipped");                  // no name, no domain → nothing is asked

// Every request has its own idempotency key.
const keys = calls.map((c) => c.key);
assert.ok(keys.every((k) => k?.length >= 16), "keys");
assert.equal(new Set(keys).size, keys.length);

// Edit a text cell → cascade re-runs Domain → Company → Industry for that row only.
const before = calls.length;
const web = await db.one("SELECT id FROM columns WHERE table_id = $1 AND name = 'Website'", [t.id]);
await db.setText(ids[1], web.id, "gamma.dev");
await W.cascade(t.id, ["Website"], [ids[1]]);
await W.drain(20000);
assert.equal((await cell(ids[1], org.id)).display, "GAMMA");
assert.equal(calls.length - before, 1);

// Run "empty" only re-queues blank / skipped / error cells.
assert.equal(await db.queueCells(org.id, null, "empty"), 1);
await W.drain(20000);

// A second run adds to what was already spent.
const spent1 = Number((await cell(ids[0], org.id)).usd);
await db.queueCells(org.id, [ids[0]]);
await W.drain(20000);
const spent2 = Number((await cell(ids[0], org.id)).usd);
assert.ok(spent2 > spent1, `spent ${spent1} -> ${spent2}`);

// Editing an input while the cell is running keeps the old attempt, then drops its result.
await db.pool.query("UPDATE cells SET status = 'running', rerun = false, attempt = billed_attempt + 1 WHERE row_id = $1 AND column_id = $2", [String(ids[0]), org.id]);
assert.equal(await db.queueCells(org.id, [ids[0]]), 1);
let running = await cell(ids[0], org.id);
assert.equal(running.status, "running");
assert.equal(running.rerun, true);
assert.equal(await db.settleCell(ids[0], org.id, running.attempt, { status: "done", display: "STALE", value: null, usd: 0.5, error: null }), "requeued");
running = await cell(ids[0], org.id);
assert.equal(running.status, "queued");
assert.notEqual(running.display, "STALE");
assert.ok(Number(running.usd) >= spent2 + 0.5 - 1e-9);
await W.drain(20000);
assert.equal((await cell(ids[0], org.id)).display, "ACME");

// The same lead search does not insert the rows again, and a second pass does not requeue them.
const once = await db.insertRows(t.id, [{ "First name": "Dee" }, { "First name": "Eve" }], 7);
const twice = await db.insertRows(t.id, [{ "First name": "Dee" }, { "First name": "Eve" }], 7);
assert.deepEqual(once.map(String), twice.map(String));
assert.equal((await db.one("SELECT count(*)::int n FROM rows WHERE table_id = $1 AND source_key LIKE '7:%'", [t.id])).n, 2);
await W.queueNewRows(t.id, once);
const queued = await db.one("SELECT count(*)::int n FROM cells WHERE row_id = ANY($1::bigint[]) AND status = 'queued'", [once.map(String)]);
assert.ok(queued.n > 0);
await W.queueNewRows(t.id, twice);
assert.equal((await db.one("SELECT count(*)::int n FROM cells WHERE row_id = ANY($1::bigint[]) AND status = 'queued'", [once.map(String)])).n, queued.n);

// Change pages stay on the last row instead of jumping to now.
await db.pool.query("UPDATE cells SET updated_at = '2020-01-01T00:00:00Z'");
const stamp = (row: string | number, col: number, ts: string) => db.pool.query("UPDATE cells SET updated_at = $3 WHERE row_id = $1 AND column_id = $2", [String(row), col, ts]);
await stamp(ids[0], dom.id, "2024-01-01T00:00:01Z");
await stamp(ids[1], dom.id, "2024-01-01T00:00:02Z");
await stamp(ids[2], dom.id, "2024-01-01T00:00:03Z");
let page = await db.changedCells(t.id, "2023-01-01T00:00:00Z", 2);
assert.equal(page.cells.length, 2);
assert.equal(page.more, true);
page = await db.changedCells(t.id, page.now, 2);
assert.equal(page.more, false);
assert.equal(page.cells.length, 1);
assert.equal(String(page.cells[0].row_id), String(ids[2]));

// Apollo is down: the backup answers and nobody notices. Both are down: the cell is an error and keeps what was spent.
down.add("/organizations/enrich");
await db.queueCells(org.id, [ids[0]]);
await W.drain(20000);
assert.equal((await cell(ids[0], org.id)).status, "done", (await cell(ids[0], org.id)).error);
assert.ok((await cell(ids[0], org.id)).display.toLowerCase().includes("acme"));
const spent3 = Number((await cell(ids[0], org.id)).usd);
down.add("/company/enrich/base");
await db.queueCells(org.id, [ids[0]]);
await W.drain(20000);
const errCell = await cell(ids[0], org.id);
assert.equal(errCell.status, "error");
assert.match(errCell.error, /503/);
assert.equal(Number(errCell.usd), spent3);
down.clear();
forgetHealth();

// A waterfall passes over a provider that is down. When nobody found anything and one was down, that is an error, not a blank.
down.add("/find-email/person");
await db.queueCells(em.id, [ids[1]]);
await W.drain(20000);
assert.equal((await cell(ids[1], em.id)).display, "ann@gamma.dev");
down.add("/email-finder").add("/people/match");
await db.queueCells(em.id, [ids[1]]);
await W.drain(20000);
assert.equal((await cell(ids[1], em.id)).status, "error");
down.clear();
forgetHealth();

// The finder that checks its own addresses is not checked a second time.
const mapping = { firstName: "Dan", lastName: "Poe", domain: "acme.com" };
const verifies = count("/verify-email");
const dan = await R.runCell({ type: "waterfall", config: { kind: "email", verify: true, steps: [{ preset: "anymail_email", inputs: mapping }] } }, ctx, "k-dan");
assert.equal(dan.display, "dan@acme.com");
assert.equal(dan.value.verify, "ok");
assert.equal(count("/verify-email"), verifies);

// A cell never spends more than its limit, backups included.
const asked = calls.length;
await assert.rejects(R.runCell({ type: "enrich", config: { preset: "company", inputs: { domain: "acme.com" }, maxUsd: 0.001 } }, ctx, "k-limit"), (e: { code?: string }) => e.code === "BUDGET");
assert.equal(calls.length, asked);
for (const p of P.PRESETS) if (!p.local && p.id !== "custom") {
  assert.ok(P.presetLimit(p.id) >= p.rate, `${p.id}: limit ${P.presetLimit(p.id)} is under its price ${p.rate}`);
  assert.ok(P.publicPresets().find((x) => x.id === p.id)!.tool, `${p.id} has an endpoint`);
}
for (const src of P.publicSources()) assert.ok(src.maxRate >= src.rate, src.id);

// Custom endpoint: any Monid endpoint, with a price limit the user sets.
const custom = (config: object) => R.runCell({ type: "enrich", config: { preset: "custom", ...config } }, ctx, "k-custom");
const answer = await custom({ tool: "exa /answer", body: '{"body":{"query":"What does {{Company}} sell?"}}', maxUsd: 0.006, pick: "answer" });
assert.equal(answer.display, "Rockets");
assert.equal(calls.at(-1)!.body.query, "What does Acme sell?");
assert.equal(calls.at(-1)!.maxCost, 0.006);
await assert.rejects(custom({ tool: "serper:search", body: "{}", maxUsd: 1 }), /provider and the endpoint/);
await assert.rejects(custom({ tool: "exa /answer", body: "{}" }), /most one row may cost/);
await assert.rejects(custom({ tool: "exa /answer", body: '{"query2":1}', maxUsd: 1 }), /the input is/);

// An AI cell goes to the gateway, falls back to another model, and records its cost.
process.env.CLOUDFLARE_ACCOUNT_ID = "acc";
process.env.CLOUDFLARE_API_TOKEN = "test";
const ai = { type: "ai", config: { prompt: "Say hi to {{Company}}" } };
const hi = await R.runCell(ai, ctx, "k-ai");
assert.equal(hi.display, "hi there");
assert.ok(hi.usd > 0 && hi.usd < 0.01, `ai cost ${hi.usd}`);
modelDown = models[0]!;
assert.equal((await R.runCell(ai, ctx, "k-ai2")).display, "hi there");
assert.notEqual(models.at(-1), modelDown);
modelDown = "";
assert.deepEqual(tooDear, []);

// An older database has rows without source_key. The index must be created after that column.
await db.pool.query("DROP INDEX IF EXISTS rows_source_key");
await db.pool.query("ALTER TABLE rows DROP COLUMN source_key");
await db.migrate();
assert.equal((await db.one("SELECT column_name FROM information_schema.columns WHERE table_name = 'rows' AND column_name = 'source_key'")).column_name, "source_key");
assert.equal((await db.one("SELECT indexname FROM pg_indexes WHERE indexname = 'rows_source_key'")).indexname, "rows_source_key");

const demoSource = await db.queueSource(t.id, "find_people", { titles: "head of growth", limit: "10" });
const demoRow = await db.one("SELECT source, status, input FROM sources WHERE id = $1", [demoSource]);
assert.equal(demoRow.source, "find_people");
assert.equal(demoRow.status, "queued");
const demoInput = typeof demoRow.input === "string" ? JSON.parse(demoRow.input) : demoRow.input;
assert.equal(demoInput.titles, "head of growth");
assert.equal(demoInput.limit, "10");
const demoCol = await db.addColumn(t.id, "HQ", "enrich", { preset: "apollo_company", inputs: { domain: "{{Domain}}" } }, false);
assert.equal(demoCol.name, "HQ");
const again = await db.addColumn(t.id, "HQ", "enrich", { preset: "apollo_company", inputs: { domain: "{{Domain}}" } }, false);
assert.equal(again.name, "HQ 2");
assert.equal(again.queued, 0);
const upper = await db.addColumn(t.id, "Upper", "formula", { expr: "upper({{First name}})" }, true);
assert.equal(upper.queued, ids.length + once.length);
const { handleApi } = await import("./api");
const changes = await (await handleApi("GET", new URL(`http://local/api/tables/${t.id}/changes`), null)).json() as { columns: [number, string, number][] };
assert.ok(changes.columns.some((c) => c[1] === "Upper"));
const api = async (method: string, path: string, body: unknown = null) => (await handleApi(method, new URL(`http://local${path}`), body)).json() as Promise<any>;
const est = await api("GET", `/api/columns/${em.id}/estimate?mode=all`);
assert.ok(est.rows > 0 && est.total > 0 && est.max > est.total, JSON.stringify(est));
assert.equal((await api("GET", "/api/busy")).busy, true); // the lead search and "Upper" wait
const meta = await api("GET", "/api/meta");
assert.ok(meta.presets.length >= 15 && meta.sources.length === 3 && meta.models.length);
assert.equal(JSON.stringify(meta).toLowerCase().includes("graphed"), false);
const { agentPrompt } = await import("./prompt");
const prompt = agentPrompt("https://tables.example.com");
assert.match(prompt, /app\.mjs call https:\/\/tables\.example\.com/);
assert.match(prompt, /website or who I sell to/);
assert.match(prompt, /waterfall/);
for (const id of prompt.match(/"source":"(\w+)"/g) || []) assert.ok(P.sourceById[id.slice(10, -1)], id);

console.log("all tests passed");
await db.pool.end();
process.exit(0);
