import "./setup";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Kysely } from "kysely";
import { timing, type Route } from "@app/client";
import { siteVisits, type Person } from "@app/client/steps";
import type { Database } from "../src/db/types";
import { Services } from "../src/services";
import { checkPrices, maxUsdOf, sameCompany, ToolPending, TOOLS, tools as paid, type ToolName, type ToolRun, type ToolsClient } from "../src/tools";
import { medianPrice, readStorePage, storePrices } from "../src/tam/store-scan";
import { createAccountRequest, processAccountRequest } from "../src/tam/account-requests";
import { sweepFounders } from "../src/tam/contacts-refresh";
import { findTopEmails, verifyTopEmails } from "../src/tam/email-verify";
import { approveJob, runAdhoc } from "../src/tam/enrichment";
import { sweepMoneyTitles } from "../src/tam/money-titles";
import { refreshWhyNow } from "../src/tam/priority";
import { collectFunding } from "../src/tam/prospect-sources";
import { freshDb } from "./helpers";

timing.second = 0;
const DAY = 86_400_000;
const monthsAgo = (n: number) => new Date(Date.now() - n * 30.4 * DAY).toISOString().slice(0, 7);

/** Paid lookups answered from a table: tool → answer. Counts what was asked. */
class Fake implements ToolsClient {
  calls: { tool: string; input: Record<string, any>; key: string }[] = [];
  constructor(private answers: Partial<Record<ToolName, (input: Record<string, any>) => unknown>>, private usd?: number) {}
  async run(tool: string, input: Record<string, unknown>, { key, maxUsd }: { key: string; maxUsd: number }): Promise<ToolRun> {
    this.calls.push({ tool, input, key });
    const answer = this.answers[tool as ToolName];
    if (!answer) throw new Error(`no answer for ${tool}`);
    const output = answer(input);
    const n = tool === "find_people" ? (output as { people: unknown[] }).people.length : 1;
    const usd = this.usd ?? TOOLS[tool as ToolName].usd * n;
    assert.ok(usd <= maxUsd + 1e-9, `${tool}: $${usd} is over its limit $${maxUsd}`);
    return { output, usd };
  }
}

describe("paid lookups", () => {
  const input: Record<ToolName, Record<string, unknown>> = {
    tech_stack: { domain: "acme.com" }, company_basics: { domain: "acme.com" }, company_full: { domain: "acme.com" }, store_scan: { domain: "acme.com", revenue: true }, instagram_profile: { handle: "acme" },
    web_search: { q: "acme" }, web_answer: { question: "what does Acme sell?" }, find_people: { domains: ["acme.com"], titles: ["CMO"], limit: 10 }, person_now: { linkedin: "https://www.linkedin.com/in/x", employer: "Acme" },
    work_email: { name: "Ada Lovelace", domain: "acme.com", linkedin: "https://www.linkedin.com/in/x" }, verify_email: { email: "a@acme.com" }, funded_companies: { since: "2026-12-01", page: 1 },
  };
  for (const name of Object.keys(TOOLS) as ToolName[]) {
    it(`${name}: its limit covers every one of its sources`, async () => {
      const steps: number[] = [];
      const ask = async (routes: Route[]) => {
        assert.ok(routes.length, "no source");
        steps.push(Math.max(...routes.map((r) => r.maxCost)));
        return name === "person_now" && steps.length === 1 ? { company: "Globex", companyLinkedin: "https://www.linkedin.com/company/globex" } : null;
      };
      if (name === "store_scan") for (const routes of [siteVisits("acme.com"), [storePrices("acme.com")]]) await ask(routes as Route[]);
      else await TOOLS[name].run(input[name] as never, ask as never);
      const total = steps.reduce((a, b) => a + b, 0);
      const max = maxUsdOf(name, name === "find_people" ? 10 : 1);
      assert.ok(total <= max + 1e-9, `sources may cost $${total}, the limit is $${max}`);
      assert.ok(TOOLS[name].usd <= TOOLS[name].maxUsd);
    });
  }

  it("a source that is still working is pending, any other error says what it cost", async (t) => {
    t.after(() => { globalThis.fetch = real; delete process.env.MONID_API_KEY; });
    const real = globalThis.fetch;
    process.env.MONID_API_KEY = "test";
    const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;
    globalThis.fetch = reply(202, { runId: "r1", status: "RUNNING" });
    await assert.rejects(paid.run("verify_email", { email: "a@b.com" }, { key: "k1", maxUsd: 0.0141, timeoutSeconds: 0 }), ToolPending);
    globalThis.fetch = reply(402, { message: "no balance" });
    await assert.rejects(paid.run("verify_email", { email: "a@b.com" }, { key: "k2", maxUsd: 0.0141 }), (e: Error & { usd?: number }) => !(e instanceof ToolPending) && typeof e.usd === "number");
    await assert.rejects(paid.run("nope", {}, { key: "k3", maxUsd: 1 }), /no such lookup/);
  });

  it("only a price that went up stops a plan", async () => {
    const at = (factor: number) => checkPrices((async (provider: string, endpoint: string) => {
      const tool = Object.values(TOOLS).find((x) => x.price?.[0] === provider && x.price[1] === endpoint)!;
      return { provider, endpoint, price: { type: "PER_CALL", amount: { value: tool.price![2] * factor, currency: "USD" } } };
    }) as never);
    assert.equal((await at(1.04)).filter((p) => p.changed).length, 0);
    assert.equal((await at(0.5)).filter((p) => p.changed).length, 0);
    assert.ok((await at(1.2)).every((p) => p.changed));
    assert.equal((await checkPrices((async () => { throw new Error("down"); }) as never)).filter((p) => p.changed).length, 0);
  });

  it("company names match loosely, never on nothing", () => {
    assert.ok(sameCompany("Acme Brands Inc.", "Acme Brands"));
    assert.ok(!sameCompany("Globex", "Acme"));
    assert.ok(!sameCompany("", "Acme"));
  });
});

describe("store scan", () => {
  it("reads currency, switcher and markets from a store's homepage", () => {
    const html = `<script>Shopify.currency = {"active":"CAD","rate":"1.0"};</script>
      <link rel="alternate" hreflang="en-CA" href="/"><link rel="alternate" hreflang="en-US" href="/en-us"><link rel="alternate" hreflang="fr-ca" href="/fr">
      <form method="post" action="/localization" id="f"><input type="hidden" name="country_code" value="CA"></form>`;
    assert.deepEqual(readStorePage(html), { currency: "CAD", switcher: true, markets: ["CA", "US"] });
    assert.deepEqual(readStorePage("<html></html>"), { currency: null, switcher: false, markets: [] });
  });
  it("takes the median price and leaves free samples out", () => {
    assert.equal(medianPrice([{ price: "0.00" }, { price: "10.00" }, { price: 30 }, { price: "20.00" }, { price: "x" }]), 20);
    assert.equal(medianPrice([]), null);
  });
});

describe("sweeps and requests against Postgres", () => {
  let db: Kysely<Database>;
  let drop: () => Promise<void>;
  before(async () => { ({ db, drop } = await freshDb("lookups")); });
  after(async () => drop());
  beforeEach(async () => {
    for (const t of ["contacts", "enrichment_job_items", "provider_runs", "enrichment_jobs", "refresh_requests", "prospect_candidates", "observations", "accounts"] as const) await db.deleteFrom(t).execute().catch(async () => { /* linked rows go with their account */ });
    await db.updateTable("app_settings").set({ value: "true" }).where("key", "=", "paid_enrichment_enabled").execute();
    await db.updateTable("spend_limits").set({ cap_usd: 50 }).execute();
  });
  const account = async (domain: string, more: Record<string, unknown> = {}) => String((await db.insertInto("accounts").values({ domain, name: domain.split(".")[0], tam_segment: "saas", revenue_annual_usd: "20000000", ...more } as never).returning("id").executeTakeFirstOrThrow()).id);
  const person = (name: string, title: string, domain: string, more: Partial<Person> = {}): Person => ({ name, title, domain, company: domain.split(".")[0], linkedin: `https://www.linkedin.com/in/${name.toLowerCase().replace(/ /g, "-")}`, ...more });

  it("new hires: asks for recent starters only, books what was found, and keeps an earlier hire at a re-check", async () => {
    const id = await account("acme.com");
    await account("globex.com");
    const tools = new Fake({ find_people: () => ({ people: [person("Ada Cole", "CMO", "acme.com", { started: monthsAgo(2) }), person("Bo Reed", "Accountant", "acme.com", { started: monthsAgo(1) }), person("Cy Dunn", "VP Marketing", "elsewhere.com")] }) });
    const r = await sweepMoneyTitles(db, new Services(tools));
    assert.deepEqual([r.domains, r.calls, r.people, r.hires, r.accountsWithHire, r.usd], [2, 1, 1, 1, 1, 0.0057]);
    assert.equal(tools.calls[0].input.startedWithin, 12);
    assert.deepEqual(tools.calls[0].input.domains.sort(), ["acme.com", "globex.com"]);
    assert.ok(tools.calls[0].input.titles.includes("CMO"));
    const a = () => db.selectFrom("accounts").select(["money_hire_name", "money_hire_title"]).where("id", "=", id).executeTakeFirstOrThrow();
    assert.deepEqual(await a(), { money_hire_name: "Ada Cole", money_hire_title: "CMO" });
    assert.equal((await db.selectFrom("contacts").select("source").execute()).map((c) => c.source).join(), "people_search");

    assert.equal((await sweepMoneyTitles(db, new Services(tools))).calls, 0); // checked just now
    await db.updateTable("accounts").set({ money_titles_checked_at: new Date(Date.now() - 31 * DAY) }).execute();
    const none = new Fake({ find_people: () => ({ people: [] }) });
    await sweepMoneyTitles(db, new Services(none));
    assert.equal(none.calls[0].input.startedWithin, 3);
    assert.equal((await a()).money_hire_name, "Ada Cole"); // still in the first year
  });

  it("a sweep stops when its month's allowance is used up, and leaves the rest for later", async () => {
    for (let i = 0; i < 60; i++) await account(`shop${i}.com`, { tam_segment: "ecommerce", revenue_annual_usd: "5000000" });
    // Each search may bring 100 people ($0.23): $2 a month is reached on the way.
    const crowd = new Fake({ find_people: (q) => ({ people: Array.from({ length: 100 }, (_, i) => person(`Person ${q.domains[0]} ${i}`, "Founder", q.domains[0])) }) });
    const spentBefore = await sweepFounders(db, new Services(crowd));
    assert.equal(spentBefore.stopped, undefined);
    await db.updateTable("provider_runs").set({ billed_usd: "1.9" }).where("adapter", "=", "people_founders").where("id", "=", (await db.selectFrom("provider_runs").select("id").executeTakeFirstOrThrow()).id).execute();
    await db.updateTable("accounts").set({ founders_checked_at: null }).execute();
    const second = await sweepFounders(db, new Services(new Fake({ find_people: () => ({ people: [] }) })), { concurrency: 1, maxDomains: 10 });
    assert.match(second.stopped ?? "", /\$2 a month for founders is used up/);
    assert.equal(second.domains, 0);
  });

  it("emails: finds one for an account without any, then checks only what came from elsewhere", async () => {
    const hire = { money_hire_start: new Date(Date.now() - 20 * DAY), money_hire_title: "CMO" };
    const [one, two] = [await account("acme.com", hire), await account("globex.com", hire)];
    await db.insertInto("contacts").values([
      { account_id: one, full_name: "Ada Cole", title: "CMO", role_bucket: "buyer", linkedin_url: "https://www.linkedin.com/in/ada", source: "people_search" },
      { account_id: one, full_name: "Fay Hill", title: "Founder", role_bucket: "founder", source: "people_search" },
      { account_id: two, full_name: "Gus Lane", title: "CMO", role_bucket: "buyer", work_email: "Gus@globex.com", source: "sheet" },
      { account_id: two, full_name: "Hal Moss", title: "VP Marketing", role_bucket: "buyer", source: "people_search" },
    ] as never).execute();
    await refreshWhyNow(db);
    const tools = new Fake({ work_email: () => ({ email: "ada@acme.com", status: "ok" }), verify_email: () => ({ status: "invalid" }) });
    const found = await findTopEmails(db, new Services(tools));
    assert.deepEqual([found.queued, found.asked, found.found, found.billedUsd], [1, 1, 1, 0.0195]);
    assert.deepEqual(tools.calls[0].input, { name: "Ada Cole", domain: "acme.com", linkedin: "https://www.linkedin.com/in/ada" });
    const checked = await verifyTopEmails(db, new Services(tools));
    assert.deepEqual([checked.queued, checked.byStatus], [1, { invalid: 1 }]); // the one just found was checked when it was found
    assert.equal(tools.calls[1].input.email, "gus@globex.com");
    // Its only address bounces, so the other account now needs one too.
    assert.equal((await findTopEmails(db, new Services(tools), { dryRun: true })).queued, 1);
  });

  it("funding: queues early rounds, skips late ones and what the database has, and moves its date on", async () => {
    await account("known.com");
    const tools = new Fake({ funded_companies: () => ({ more: false, companies: [{ domain: "new.io", name: "New", stage: "Seed", date: "2026-12-20", usd: 3e6 }, { domain: "late.io", stage: "Series E", usd: 3e8 }, { domain: "known.com", stage: "Seed" }] }) });
    const r = await collectFunding(db, new Services(tools));
    assert.deepEqual([r.signals, r.kept, r.added, r.usd], [3, 2, 1, 0.026]);
    assert.deepEqual((await db.selectFrom("prospect_candidates").select(["domain", "source"]).execute()), [{ domain: "new.io", source: "funding" }]);
    const state = (await db.selectFrom("app_settings").select("value").where("key", "=", "prospect_funding_state").executeTakeFirstOrThrow()).value as { since: string };
    assert.equal(state.since, new Date().toISOString().slice(0, 10));
  });

  it("a request: the plan's model cost, the people, their emails and the answer are all saved and added up", async (t) => {
    const real = globalThis.fetch;
    t.after(() => { globalThis.fetch = real; delete process.env.CLOUDFLARE_ACCOUNT_ID; delete process.env.AI_GATEWAY_TOKEN; });
    process.env.CLOUDFLARE_ACCOUNT_ID = "test";
    process.env.AI_GATEWAY_TOKEN = "test";
    const plan = { groups: [], contacts: { titles: ["CMO"], limit: 2 }, research: ["What does Acme (acme.com) sell?"], reply: "Looking." };
    let asked: any;
    globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
      asked = JSON.parse(init.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan) }, finish_reason: "stop" }], usage: { prompt_tokens: 10_000, completion_tokens: 1000 } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as never;
    const id = await account("acme.invalid", { name: "Acme" });
    const tools = new Fake({
      find_people: () => ({ people: [person("Ada Cole", "CMO", "acme.invalid"), person("Bo Reed", "VP Marketing", "acme.invalid")] }),
      work_email: (q) => (q.name === "Ada Cole" ? { email: "ada@acme.invalid", status: "ok" } : null),
      web_answer: () => ({ answer: "Anvils.", citations: [{ url: "https://example.com/a", title: "A" }] }),
    }, 0.001);
    const req = await createAccountRequest(db, id, "who runs marketing, and what do they sell?", "rep@example.com");
    await processAccountRequest(db, new Services(tools), req);
    const row = await db.selectFrom("refresh_requests").selectAll().where("id", "=", req).executeTakeFirstOrThrow();
    assert.equal(row.error, null);
    const result = row.result as { steps: { step: string; status: string; found: string[] }[]; llmUsd: number };
    assert.deepEqual(result.steps.filter((s) => /contacts|research/.test(s.step)).map((s) => [s.status, s.found.length]), [["done", 2], ["done", 1]]);
    assert.ok(Math.abs(result.llmUsd - 0.0015) < 1e-9); // 10,000 in at $0.10 and 1,000 out at $0.50 a million
    assert.equal(Number(row.cost_usd), 0.0055); // four lookups and the model
    assert.match((row.plan as { planner: string }).planner, /haiku/);
    assert.equal(asked.temperature, undefined);
    const contacts = await db.selectFrom("contacts").select(["full_name", "work_email", "email_status"]).orderBy("full_name").execute();
    assert.deepEqual(contacts, [{ full_name: "Ada Cole", work_email: "ada@acme.invalid", email_status: "valid" }, { full_name: "Bo Reed", work_email: null, email_status: null }]);
  });

  it("a lookup left behind by a restart is taken up again with its own key, and only then", async () => {
    const id = await account("left.invalid");
    const { id: jobId } = await db.insertInto("enrichment_jobs").values({ stage: "t", account_ids: [id], groups: [], plan: JSON.stringify({ perAccount: [], byAdapter: {}, excluded: [] }), est_usd: 0, max_usd: 0, created_by: "t" }).returning("id").executeTakeFirstOrThrow();
    await approveJob(db, jobId, { capUsd: 1, by: "t", approvalText: "ok" });
    const tools = new Fake({ web_answer: () => ({ answer: "Yes.", citations: [] }) });
    const call = { accountId: id, adapter: "web_answer", toolId: "web_answer", input: { question: "Still there?" }, estUsd: 0.005, maxUsd: 0.0058, freshnessDays: 30 };
    assert.equal((await runAdhoc(db, tools, jobId, call)).status, "fresh");
    const mine = db.updateTable("provider_runs").where("account_id", "=", id);
    await mine.set({ status: "started", result: null, billing_settled: false, started_at: new Date() }).execute();
    assert.equal((await runAdhoc(db, tools, jobId, call)).status, "blocked");
    await mine.set({ started_at: new Date(Date.now() - 20 * 60_000) }).execute();
    assert.equal((await runAdhoc(db, tools, jobId, call)).status, "fresh");
    assert.equal(tools.calls.length, 2);
    assert.equal(tools.calls[0].key, tools.calls[1].key);
  });
});
