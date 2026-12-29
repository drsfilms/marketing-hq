// Offline tests: fake Monid, fake AI Gateway, in-memory PGlite. `node test.mjs` (exit code = result).
process.env.PGLITE_DIR = "memory";
process.env.NO_WORKER = "1";
delete process.env.DATABASE_URL;
const PORT = 4399;
process.env.PORT = String(PORT);

const assert = (await import("node:assert/strict")).default;
const { timing, forgetHealth } = await import("@app/client");
const db = await import("./lib/db.mjs");
const score = await import("./lib/score.mjs");
const runner = await import("./lib/runner.mjs");
const views = await import("./lib/views.mjs");
const sources = await import("./lib/sources.mjs");

let passed = 0;
const t = async (name, fn) => { try { await fn(); passed++; console.log(`ok  ${name}`); } catch (e) { console.error(`FAIL ${name}\n`, e); process.exitCode = 1; } };
const calls = []; // "provider endpoint" of every paid lookup
const recent = new Date(Date.now() - 20 * 864e5).toISOString();
const just = new Date(Date.now() - 5 * 864e5).toISOString();

// The answers of Monid's providers, by endpoint. `down` holds the ones that fail in a test.
const down = new Set();
const PRICE = 0.002;
const answers = {
  "litescrape /web/fetch": ({ body }) => (body.url === "https://acme.test" ? { url: body.url, content: "Acme sells shipping software to ecommerce brands.", target_status: 200 } : { url: body.url, content: "Not found", target_status: 404 }),
  "keenable /v1/fetch": () => ({ target_status: 404 }),
  "apollo /mixed_companies/search": ({ queryParams: q }) => (q["q_organization_domains_list[]"]
    ? { organizations: [{ id: "o2", name: "Bolt Pet", primary_domain: "boltpet.test" }] }
    : { pagination: { total_entries: 1234, total_pages: 13 }, organizations: q.page > 1 ? [] : [
      { id: "o1", organization_id: "o1", name: "Glow Skin Co", primary_domain: "glowskin.test", organization_city: "Austin", organization_state: "Texas", organization_country: "United States", organization_revenue: 8e6, organization_revenue_printed: "8M", organization_headcount_twelve_month_growth: 0.22, founded_year: 2018 },
      { id: "o2", organization_id: "o2", name: "Bolt Pet", primary_domain: "boltpet.test", organization_city: "Denver", organization_state: "Colorado", organization_country: "United States", organization_revenue: 30e6 },
      { id: "o3", organization_id: "o3", name: "Casino Max", primary_domain: "casinomax.test", organization_city: "Toronto", organization_country: "Canada" },
    ] }),
  "context.dev /company/search": ({ body }) => (body.cursor ? { results: [], next_cursor: null } : { next_cursor: null, results: [{ name: "Round Robin", domain: "roundrobin.test", industries: ["Apparel"], employees: { min: 11, max: 50 }, headquarters: { city: "Denver", region: "Colorado", country_code: "US" }, funding: { latest_round: { type: "seed", date: recent.slice(0, 10), amount_usd: 2.5e6 } } }] }),
  "exa /search": () => ({ results: [{ url: "https://abbott.test/", title: "Abbott", entities: [{ properties: { name: "Abbott Interfast", workforce: { total: 66 }, description: "fastener maker", headquarters: { address: "190 Abbott Dr, Wheeling, Illinois 60090, US", city: "Wheeling", country: "United States" }, webTraffic: { visitsMonthly: 7263, history: [{ value: 1894 }, { value: 2362 }, { value: 4125 }, { value: 4242 }, { value: 3800 }, { value: 7263 }] } } }] }] }),
  "apollo /organizations/enrich": ({ queryParams: q }) => (q.domain !== "glowskin.test"
    ? { organization: { id: `x-${q.domain}`, name: q.domain.split(".")[0], primary_domain: q.domain } }
    : { organization: {
      id: "o1", name: "Glow Skin Co", primary_domain: q.domain, industry: "cosmetics", industries: ["cosmetics", "ecommerce"], estimated_num_employees: 60, keywords: ["skincare", "dtc"],
      city: "Austin", state: "Texas", country: "United States", organization_headcount_twelve_month_growth: 0.22,
      total_funding: 12e6, latest_funding_stage: "Series A", latest_funding_round_date: recent,
      funding_events: [{ date: recent, type: "Series A", amount: "10M", investors: "Seed Partners, Accel", news_url: "https://news.test/a" }],
      technology_names: ["Shopify", "Klaviyo", "Google Analytics"],
    } }),
  "datalegion /company/enrich/base": ({ body }) => ({ matches: [{ company: { name: { display: "Round Robin" }, domain: body.domain, industry: "apparel" } }] }),
  "anyapi /company_enrichment.aviato_funding_rounds": ({ body }) => ({ found: true, data: { fundingRounds: [{ announcedUtc: body.domain === "boltpet.test" ? just : recent, stage: "Seed", amountUsd: 5e6, companyInvestors: [{ name: "Seed Partners" }] }] } }),
  "jobspipe /stack/scan": () => ({ technologies: [{ name: "Shopify" }] }),
  "jobspipe /jobs/search": () => ({ metadata: {}, data: [{ job_title: "Head of Growth Marketing", url: "https://jobs.test/1", date_posted: recent, city: "Austin" }, { job_title: "Warehouse Associate", url: "https://jobs.test/2", date_posted: recent }] }),
  "dataforseo /serp/google-news": ({ body }) => { const q = body.keyword; return [{ items: [{ title: `${q.replace(/"/g, "")} opens second warehouse`, url: `https://news.test/${encodeURIComponent(q)}`, snippet: "expansion", time: "2 weeks ago", source: "Biz" }, { title: `${q.replace(/"/g, "")} in 2019`, url: "https://news.test/old", time: "7 years ago" }] }]; },
  "exa /answer": () => ({ answer: "Yes. They sell on Amazon [1].", citations: [{ title: "Amazon store", url: "https://amazon.test/glow" }] }),
  "fuseai /people/search": ({ body }) => { const site = body.filters?.job_company_website?.[0].value; return { profiles: site !== "glowskin.test" ? [] : [
    { full_name: "Pat Moss", job_title: "Office Manager", linkedin_url: "https://linkedin.test/pat", job_company_website: "glowskin.test" },
    { full_name: "Dana Lee", job_title: "VP Marketing", linkedin_url: "https://linkedin.test/dana", job_company_website: "glowskin.test" },
    { full_name: "Wrong Co", linkedin_url: "https://linkedin.test/x", job_company_website: "other.test" }] }; },
  "anymailfinder /find-email/person": ({ body }) => ({ email_status: "risky", email: `${body.first_name.toLowerCase()}@${body.domain}` }),
  "anymailfinder /verify-email": ({ body }) => ({ email_status: body.email.startsWith("dana") ? "valid" : "invalid" }),
  "anyapi /linkedin.profile": () => ({ found: true, data: { firstName: "Kim", currentPosition: [{ position: "COO", companyName: "New Place Inc", companyLinkedinUrl: "https://linkedin.test/company/new-place" }] } }),
  "scrapecreators /linkedin/company": () => ({ name: "New Place", website: "https://www.newplace.test" }),
};
// The answers of the language model, by what the prompt asks for.
let skipDrafts = false;
const lines = (prompt, re) => Array.from({ length: (prompt.match(re) || []).length }, (_, i) => i);
const model = (prompt) => {
  if (prompt.includes("Return ONE JSON object")) return { business: "Shipping software", offer: "Label automation", summary: "DTC brands shipping 1k+ orders a month.", buyers: ["VP Marketing", "Head of Operations"],
    industries: ["cosmetics", "pet"], keywords: ["dtc", "ecommerce"], exclude: ["casino"], employeesMin: 10, employeesMax: 500, countries: ["United States"],
    hiringRoles: ["growth marketing"], techWatch: ["shopify"], custom: [{ id: "amazon", label: "Sells on Amazon", question: "Does the company sell on Amazon?", weight: 25 }],
    segments: [{ name: "DTC skincare", source: "apollo", keywords: "skincare", employees: "11,50; 51,200", locations: "United States" }, { name: "Fasteners", source: "semantic", query: "fastener makers" }] };
  if (prompt.includes("latitude")) return { places: lines(prompt, /^\d+\. /gm).map((i) => ({ i, lat: prompt.includes("austin, TX") && i === 0 ? 30.27 : 39.74, lng: prompt.includes("austin, TX") && i === 0 ? -97.74 : -104.99 })) };
  if (prompt.includes("Score each company")) return { scores: lines(prompt, /^\d+\. /gm).map((i) => ({ i, fit: i === 0 ? 90 : 40, why: "test" })) };
  if (prompt.includes("Write one draft per account")) return { items: lines(prompt, /^\d+\. .* · tier /gm).map((i) => (skipDrafts ? { i, skip: true, why: "News is about another company" }
    : { i, why: "Raised a Series A this month", summary: "Sells skincare. Fits.", subject: "growth after the raise", opener: "New funding usually means new growth targets.", body: "", intro: "Acme helps DTC brands ship. They thought of you." })) };
  if (prompt.includes("Event types")) return { items: lines(prompt, /^\d+\. company=/gm).map((i) => ({ i, keep: i === 0, type: "expansion", event: "Opens second warehouse" })) };
  if (prompt.includes("best customers")) { assert.match(prompt, /acme\.test: Acme sells shipping/); return { searches: ["shipping software makers"] }; }
  throw new Error(`unexpected prompt ${prompt.slice(0, 80)}`);
};

process.env.CLOUDFLARE_ACCOUNT_ID = "test";
timing.second = 0;
const realFetch = globalThis.fetch;
let runs = 0;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.startsWith("http://localhost")) return realFetch(url, init);
  const body = JSON.parse(init.body);
  if (u.includes("chat/completions")) {
    assert.ok(!("temperature" in body), "the models refuse a temperature");
    return Response.json({ choices: [{ message: { content: JSON.stringify(model(body.messages.at(-1).content)) }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 200 } });
  }
  const id = `${body.provider} ${body.endpoint}`;
  calls.push(id);
  if (!answers[id]) throw new Error(`unexpected endpoint ${id}`);
  if (down.has(id)) return Response.json({ runId: `r${++runs}`, status: "FAILED", reason: "search failed", cost: { value: 0 } });
  return Response.json({ runId: `r${++runs}`, status: "COMPLETED", output: answers[id](body.input), providerResponse: { httpStatus: 200 }, cost: { value: PRICE } });
};
const breaks = async (ids, fn) => { ids.forEach((x) => down.add(x)); forgetHealth(); try { return await fn(); } finally { down.clear(); forgetHealth(); } };

await t("score: fit rules + tiers", () => {
  const icp = { employeesMin: 10, employeesMax: 500, countries: ["United States"], industries: ["cosmetics"], exclude: ["casino"] };
  const good = score.fitRules({ employees: 60, country: "United States", industry: "cosmetics" }, icp);
  assert.equal(good.score, 100);
  const bad = score.fitRules({ employees: 60, country: "Canada", name: "Casino Max", industry: "gaming casino" }, icp);
  assert.ok(bad.score < 35, `bad fit ${bad.score}`);
  assert.equal(score.tierOf(80), "A"); assert.equal(score.tierOf(60), "B"); assert.equal(score.tierOf(40), "C"); assert.equal(score.tierOf(10), "D");
  assert.equal(score.employeesOf({ employees_range: "11–50" }), 31);
});
await t("score: heat decays, static counts once, caps per type", () => {
  const now = Date.now();
  const fresh = score.heatScore([{ type: "funding", point: "x", occurred_at: new Date(now) }], { now });
  const old = score.heatScore([{ type: "funding", point: "x", occurred_at: new Date(now - 60 * 864e5) }], { now });
  assert.equal(fresh.heat, 35); assert.ok(old.heat < 10);
  const two = score.heatScore([{ type: "tech_match", point: "a", occurred_at: new Date(now) }, { type: "tech_match", point: "b", occurred_at: new Date(now) }], { now });
  assert.equal(two.heat, 12);
  const many = score.heatScore(Array.from({ length: 5 }, () => ({ type: "news", point: "n", occurred_at: new Date(now) })), { now });
  assert.equal(many.heat, 23);
  assert.equal(score.heatScore([{ type: "demo_request", point: "d", occurred_at: new Date(now) }], { now }).label, "Hot");
  assert.equal(score.quadrant(80, 30), "Work now"); assert.equal(score.quadrant(80, 5), "Warm up");
});
await t("sources: what a full run costs", () => {
  assert.deepEqual(sources.estimate("apollo", { max: "250" }), { rows: 250, usd: 0.078 });
  assert.deepEqual(sources.estimate("semantic", { query: "a\nb", max: "50" }), { rows: 100, usd: 0.04 });
  assert.equal(sources.estimate("domains", { domains: "a.com, b.com" }).usd, 0);
});

await db.open();
const wsId = await db.insert("workspaces", { slug: "acme", name: "Acme", website: "https://acme.test", icp: {}, settings: { investors: ["seed partners"], halfLifeDays: 30 }, inbound_token: "tok123" });
const runJob = async (kind, payload) => { const id = await runner.enqueue({ ws_id: wsId, kind, payload }); await runner.runInline(id); const j = await db.one(`SELECT * FROM jobs WHERE id = ?`, id); assert.equal(j.status, "done", j.error || j.note); return j; };

await t("setup writes ICP, settings, proposed segments; reset replaces them", async () => {
  await runJob("setup", { notes: "" });
  await runJob("setup", { notes: "", reset: true });
  const w = await db.workspace("acme");
  assert.equal(w.icp.employeesMin, 10); assert.deepEqual(w.settings.techWatch, ["shopify"]); assert.equal(w.settings.custom[0].id, "amazon");
  assert.deepEqual(w.settings.investors, ["seed partners"]);
  assert.equal(await db.count(`SELECT COUNT(*)::int AS n FROM segments WHERE ws_id = ? AND status = 'proposed'`, wsId), 2);
});
await t("segment run builds TAM, geocodes, AI fit, ranks", async () => {
  const seg = await db.one(`SELECT * FROM segments WHERE ws_id = ? AND source = 'apollo'`, wsId);
  const j = await runJob("segment", { segment_id: seg.id, mode: "test" });
  assert.match(j.note, /3 companies \(3 new\) of 1,234/);
  const rows = await db.all(`SELECT * FROM accounts WHERE ws_id = ? ORDER BY rank`, wsId);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].domain, "glowskin.test"); assert.equal(rows[0].rank, 1); assert.equal(rows[0].fit_llm, 90);
  assert.ok(rows.find((r) => r.domain === "glowskin.test").lat, "Austin geocoded");
  assert.equal(rows.find((r) => r.domain === "casinomax.test").lat, null, "Toronto not on the US map");
  assert.equal(rows.find((r) => r.domain === "casinomax.test").tier, "D");
  const sem = await db.one(`SELECT * FROM segments WHERE ws_id = ? AND source = 'semantic'`, wsId);
  await breaks(["context.dev /company/search"], () => runJob("segment", { segment_id: sem.id, mode: "test" })); // answered by the backup
  const ab = await db.one(`SELECT * FROM accounts WHERE domain = 'abbott.test'`);
  assert.equal(ab.company.state, "Illinois");
  assert.equal(await db.count(`SELECT COUNT(*)::int AS n FROM signals WHERE account_id = ? AND type = 'traffic_growth'`, ab.id), 1);
  assert.ok(ab.id && await db.count(`SELECT COUNT(*)::int AS n FROM ledger WHERE what = 'company search' AND usd > 0`));
});
await t("search backups: Apollo down, words take over; the last round is a signal", async () => {
  const id = await db.insert("workspaces", { slug: "backup", name: "Backup", settings: { techWatch: ["shopify"], investors: ["seed partners"], champions: [{ name: "Kim", linkedin: "https://linkedin.test/kim", company: "Old Place", domain: "oldplace.test" }] } });
  const run = async (kind, payload) => { const n = await runner.enqueue({ ws_id: id, kind, payload }); await runner.runInline(n); return db.one(`SELECT * FROM jobs WHERE id = ?`, n); };
  const seg = await db.insert("segments", { ws_id: id, name: "x", source: "apollo", inputs: { keywords: "apparel", employees: "11,50", locations: "Denver" } });
  await breaks(["apollo /mixed_companies/search"], () => run("segment", { segment_id: seg }));
  const a = await db.one(`SELECT * FROM accounts WHERE ws_id = ?`, id);
  assert.equal(a.domain, "roundrobin.test"); assert.equal(a.company.employees_range, "11–50"); assert.equal(a.company.country, "United States");
  assert.match((await db.one(`SELECT point FROM signals WHERE account_id = ?`, a.id)).point, /^Raised \$2\.5M \(seed\)/);
  // Enrich without Apollo: rounds and tools come from their own lookups.
  await breaks(["apollo /organizations/enrich"], () => run("enrich", { ids: [a.id] }));
  const types = (await db.all(`SELECT DISTINCT type FROM signals WHERE account_id = ?`, a.id)).map((r) => r.type);
  for (const x of ["funding", "shared_investor", "tech_match"]) assert.ok(types.includes(x), `${x} in ${types}`);
  // A champion who moved, and lookalikes of a customer.
  await run("signals", { types: ["job_change"] });
  assert.match((await db.one(`SELECT s.point FROM signals s JOIN accounts a ON a.id = s.account_id WHERE a.domain = 'newplace.test'`)).point, /Kim moved here from Old Place as COO/);
  const look = await db.insert("segments", { ws_id: id, name: "l", source: "lookalike", inputs: { customers: "acme.test", searches: "1", max: "10" } });
  assert.match((await run("segment", { segment_id: look, mode: "all" })).note, /^1 companies/);
  await db.run(`DELETE FROM workspaces WHERE id = ?`, id);
});
await t("enrich → funding, shared investor, tech match, headcount growth", async () => {
  const a = await db.one(`SELECT id FROM accounts WHERE domain = 'glowskin.test'`);
  await runJob("enrich", { ids: [a.id] });
  const types = (await db.all(`SELECT type FROM signals WHERE account_id = ? ORDER BY type`, a.id)).map((r) => r.type);
  for (const x of ["funding", "headcount_growth", "shared_investor", "tech_match"]) assert.ok(types.includes(x), `${x} in ${types}`);
  const acc = await db.account(a.id);
  assert.equal(acc.company.employees, 60); assert.deepEqual(acc.tech, ["Shopify", "Klaviyo", "Google Analytics"]);
});
await t("signals → hiring (role match), news, custom, buyers, feeds", async () => {
  const g = await db.one(`SELECT id FROM accounts WHERE domain = 'glowskin.test'`);
  await runJob("signals", { ids: [g.id], types: ["hiring", "news", "custom", "buyers", "feeds"] });
  const s = await db.all(`SELECT type, point FROM signals WHERE account_id = ?`, g.id);
  assert.equal(s.filter((x) => x.type === "hiring").length, 1, "only the growth marketing role matches");
  assert.ok(s.some((x) => x.type === "news")); assert.ok(s.some((x) => x.type === "custom" && /Amazon/.test(x.point)));
  const acc = await db.account(g.id);
  assert.equal(acc.company.custom.amazon.value, "Yes"); assert.equal(acc.company.custom.amazon.citations[0].url, "https://amazon.test/glow");
  const c = await db.all(`SELECT * FROM contacts WHERE account_id = ?`, g.id);
  assert.equal(c.length, 2, "wrong-domain contact dropped");
  const dana = c.find((x) => x.name === "Dana Lee");
  assert.equal(dana.email, "dana@glowskin.test"); assert.equal(dana.email_status, "ok", "checked, because the finder was not sure");
  assert.equal(c.find((x) => x.name === "Pat Moss").email, null, "only the best buyer gets a paid email search");
  const csv = await views.buyersCsv(await db.workspace("acme"), { ok: "1" });
  assert.match(csv.split("\n")[1], /Glow Skin Co.*Dana Lee.*dana@glowskin.test,ok/);
  const bolt = await db.one(`SELECT id FROM accounts WHERE domain = 'boltpet.test'`);
  assert.equal(await db.count(`SELECT COUNT(*)::int AS n FROM signals WHERE account_id = ? AND type = 'funding'`, bolt.id), 1, "the funding check found Bolt Pet");
  assert.equal(acc.heat_label, "Hot");
  // Re-running is idempotent (dedupe keys).
  const before = await db.count(`SELECT COUNT(*)::int AS n FROM signals`);
  await runJob("signals", { ids: [g.id], types: ["hiring", "custom", "feeds"] });
  assert.equal(await db.count(`SELECT COUNT(*)::int AS n FROM signals`), before);
});
await t("budget stops a job", async () => {
  await db.run(`UPDATE accounts SET enriched_at = NULL`);
  const j = await runJob("enrich", { limit: 10, budget: 0.031 });
  assert.match(j.note, /^1 enriched.*stopped at the spending limit$/); assert.ok(j.usd <= 0.031);
});
await t("views: overview, filters, matrix, csv", async () => {
  const w = await db.workspace("acme");
  const o = await views.overview(w);
  assert.equal(o.total, 4); assert.ok(o.usd > 0); assert.ok(o.bubbles.length >= 2); assert.ok(o.matrix.length >= 2); assert.ok(o.industries.length); assert.ok(o.timeline.length);
  assert.equal((await views.listAccounts(w, { tier: "A" })).rows[0].domain, "glowskin.test");
  assert.equal((await views.listAccounts(w, { state: "TX" })).total, 1);
  assert.equal((await views.listAccounts(w, { signal: "hiring" })).total, 1);
  assert.equal((await views.listAccounts(w, { quadrant: "Work now" })).rows[0].domain, "glowskin.test");
  const csv = await views.accountsCsv(w, {});
  assert.match(csv.split("\n")[0], /^rank,name,domain/); assert.match(csv.split("\n")[0], /top_signal$/);
  const d = await views.accountDetail(w, (await db.one(`SELECT id FROM accounts WHERE domain = 'glowskin.test'`)).id);
  assert.ok(d.heat_reasons.length && d.fit_reasons.length && d.signals.length && d.contacts.length);
});

// HTTP: read-only API + inbound webhook.
await import("./server.mjs");
await new Promise((r) => setTimeout(r, 300));
const base = `http://localhost:${PORT}`;
await t("team API: needs a key, GET only, revocable", async () => {
  assert.equal((await fetch(`${base}/v1/workspaces`)).status, 401);
  const key = await db.createKey("test");
  const h = { authorization: `Bearer ${key}` };
  const ws = await (await fetch(`${base}/v1/workspaces`, { headers: h })).json();
  assert.equal(ws[0].slug, "acme"); assert.equal(ws[0].inbound_token, undefined);
  const acc = await (await fetch(`${base}/v1/workspaces/acme/accounts?tier=A`, { headers: h })).json();
  assert.equal(acc.rows[0].domain, "glowskin.test");
  const one = await (await fetch(`${base}/v1/workspaces/acme/accounts/${acc.rows[0].id}`, { headers: h })).json();
  assert.ok(one.signals.length);
  assert.equal((await fetch(`${base}/v1/workspaces/acme/accounts`, { method: "POST", headers: h })).status, 405);
  assert.equal((await fetch(`${base}/v1/workspaces/acme/accounts.csv`, { headers: h })).headers.get("content-type"), "text/csv");
  assert.ok((await (await fetch(`${base}/v1`, { headers: h })).json()).endpoints);
  const k = await db.one(`SELECT id FROM api_keys WHERE name = 'test'`);
  await fetch(`${base}/api/keys/${k.id}`, { method: "DELETE" });
  assert.equal((await fetch(`${base}/v1/workspaces`, { headers: h })).status, 401);
});
await t("inbound webhook: creates + scores, rejects bad token", async () => {
  assert.equal((await fetch(`${base}/api/inbound/nope`, { method: "POST", body: "{}" })).status, 404);
  const r = await (await fetch(`${base}/api/inbound/tok123`, { method: "POST", body: JSON.stringify({ events: [{ email: "jo@newco.test", type: "demo_request", detail: "pricing call" }, { domain: "glowskin.test", type: "web_visit", detail: "/pricing" }] }) })).json();
  assert.equal(r.results[0].created, true);
  const n = await db.one(`SELECT * FROM accounts WHERE domain = 'newco.test'`);
  assert.equal(n.heat_label, "Hot");
  const page = await fetch(`${base}/`);
  assert.match(await page.text(), /TAM Map/);
  const ov = await (await fetch(`${base}/api/w/acme/overview`)).json();
  assert.equal(ov.total, 5);
});

// ---------- outbound (Ramp playbook): offers, warm intros, today, touches, cap ----------
const outbound = await import("./lib/outbound.mjs");
const { Budget } = await import("./lib/tools.mjs");
const ctx = () => ({ ws_id: wsId, job_id: null, budget: new Budget(1) });
await t("offers: verdicts + kill bottom 60% after 14 days", () => {
  const old = new Date(Date.now() - 20 * 864e5).toISOString();
  const v = score.offerVerdicts([
    { id: 1, status: "testing", sends: 1200, leads: 4, first_send: old }, { id: 2, status: "testing", sends: 1500, leads: 0, first_send: old },
    { id: 3, status: "testing", sends: 1000, leads: 1, first_send: old }, { id: 4, status: "testing", sends: 300, leads: 2, first_send: old },
  ]);
  assert.equal(v[0].cpl, 300); assert.equal(v[0].verdict, "Good"); assert.equal(v[0].kill, false);
  assert.equal(v[1].verdict, "Offer problem"); assert.equal(v[1].kill, true);
  assert.equal(v[2].verdict, "OK"); assert.equal(v[2].kill, true);
  assert.match(v[3].verdict, /Too early/); assert.equal(v[3].kill, false);
});
await t("warm intros: LinkedIn CSV parse + match → warm_path signal", async () => {
  const csv = `Notes:\n"When exporting your connection data, you may notice that some of the email addresses are missing."\n\nFirst Name,Last Name,URL,Email Address,Company,Position,Connected On\nSam,Ray,https://linkedin.test/sam,,"Boltpet, LLC",Founder,01 Jan 2025\nAl,Bo,https://linkedin.test/al,,Nobody Co,CEO,02 Jan 2025\nJo,Ko,https://linkedin.test/jo,jo@glowskin.test,Other Name,COO,03 Jan 2025\n`;
  const rows = outbound.connectionsFromCsv(csv);
  assert.equal(rows.length, 3); assert.equal(rows[0].company, "Boltpet, LLC");
  const ws = await db.workspace("acme");
  const r = await outbound.importConnections(ws, "Sam", csv);
  assert.equal(r.imported, 3); assert.equal(r.accounts, 2);
  const bolt = await db.one(`SELECT * FROM accounts WHERE domain = 'boltpet.test'`);
  assert.ok(await db.one(`SELECT 1 FROM signals WHERE account_id = ? AND type = 'warm_path'`, bolt.id));
  assert.equal((await outbound.importConnections(ws, "Sam", csv)).imported, 3);
  assert.equal(await db.count(`SELECT COUNT(*)::int AS n FROM connections`), 3);
});
await t("today: picks with reasons, drafts with offer line, contact, warm intro", async () => {
  let ws = await db.workspace("acme");
  await db.update("workspaces", ws.id, { settings: { ...ws.settings, outbound: { tiers: ["A", "B", "C", "D"], monthlyCapPct: 100, personTiers: ["A"] } } });
  await fetch(`${base}/api/w/acme/offers`, { method: "POST", body: JSON.stringify({ name: "fast", line: "We set it up in 5 days." }) });
  await fetch(`${base}/api/w/acme/offers`, { method: "POST", body: JSON.stringify({ name: "cheap", line: "It costs less than one hire." }) });
  ws = await db.workspace("acme");
  const r = await outbound.buildToday(ws, ctx(), { day: "2026-11-24" });
  assert.ok(r.drafts >= 2, r.note);
  const v = await (await fetch(`${base}/api/w/acme/today`)).json();
  const glow = v.drafts.find((d) => d.domain === "glowskin.test");
  assert.equal(glow.motion, "Ask for intro"); assert.equal(glow.contact_name, "Dana Lee"); assert.equal(glow.email_status, "ok");
  assert.match(glow.body, /^Hi Dana,\n\nNew funding/); assert.match(glow.body, /(5 days|one hire)\.\n\nWorth a look\?$/);
  assert.ok(glow.intro); assert.ok(glow.sources.length); assert.ok(glow.why);
  assert.equal(new Set(v.drafts.map((d) => d.offer_id)).size, 2, "offers rotate");
  assert.equal((await outbound.buildToday(ws, ctx(), { day: "2026-11-24" })).drafts, 0, "no repeats on one day");
});
await t("touches: sent → cool-down; reply webhook → offer stats; approved CSV", async () => {
  const ws = await db.workspace("acme");
  const v = await outbound.todayView(ws, "2026-11-24");
  const glow = v.drafts.find((d) => d.domain === "glowskin.test");
  await fetch(`${base}/api/drafts/${glow.id}/touch`, { method: "POST", body: JSON.stringify({ outcome: "sent" }) });
  const acc = await db.one(`SELECT * FROM accounts WHERE id = ?`, glow.account_id);
  assert.ok(acc.last_touched_at); assert.equal(acc.status, "PROSPECTING");
  await db.run(`UPDATE drafts SET status = 'skipped' WHERE ws_id = ? AND status = 'draft'`, ws.id);
  const again = await outbound.pickToday(await db.workspace("acme"), 25, "2026-11-25");
  assert.ok(!again.some((a) => a.id === glow.account_id), "cooling account stays off the list");
  const hook = await (await fetch(`${base}/api/inbound/tok123`, { method: "POST", body: JSON.stringify([{ type: "email_reply", email: "dana@glowskin.test", outcome: "positive", id: "r1" }, { type: "email_reply", email: "dana@glowskin.test", outcome: "positive", id: "r1" }, { type: "email_sent", email: "x@nobody.test", offer: "cheap", id: "s9" }]) })).json();
  assert.ok(hook.results[0].touch); assert.equal(hook.results[1].duplicate, true);
  const offers = await (await fetch(`${base}/api/w/acme/offers`)).json();
  const o = offers.find((x) => x.id === glow.offer_id);
  assert.equal(o.sends, 1); assert.equal(o.leads, 1); assert.equal(o.cpl, 1); assert.match(o.verdict, /Too early/);
  assert.equal(offers.find((x) => x.name === "cheap").sends >= 1, true);
  assert.equal((await db.account(glow.account_id)).status, "ENGAGED");
  const other = v.drafts.find((d) => d.id !== glow.id);
  await db.update("drafts", other.id, { status: "approved" });
  const csvOut = await (await fetch(`${base}/api/w/acme/today.csv`)).text();
  assert.match(csvOut.split("\n")[0], /^email,first_name/); assert.equal(outbound.parseCsv(csvOut).length, 2);
});
await t("today: a wrong-company signal is skipped, not drafted", async () => {
  skipDrafts = true;
  const r = await outbound.buildToday(await db.workspace("acme"), ctx(), { day: "2026-11-25" });
  skipDrafts = false;
  assert.equal(r.drafts, 0);
  const sk = await db.all(`SELECT * FROM drafts WHERE day = '2026-11-25'`);
  assert.ok(sk.length >= 1); assert.ok(sk.every((d) => d.status === "skipped" && d.body === "" && /another company/.test(d.why)));
});
await t("today: monthly cap stops the list", async () => {
  const ws = await db.workspace("acme");
  await db.update("workspaces", ws.id, { settings: { ...ws.settings, outbound: { ...ws.settings.outbound, monthlyCapPct: 1 } } });
  const r = await outbound.buildToday(await db.workspace("acme"), ctx(), { day: "2026-11-26" });
  assert.equal(r.drafts, 0); assert.match(r.note, /Monthly cap reached/);
});

await t("a lookup that fails everywhere does not stop a signals job", async () => {
  const ws = await db.workspace("acme");
  const id = await runner.enqueue({ ws_id: ws.id, kind: "signals", payload: { limit: 3, types: ["buyers", "news"], budget: 1 } });
  await breaks(["fuseai /people/search", "outbound.dev /companies/people"], () => runner.runInline(id));
  const j = await db.one(`SELECT * FROM jobs WHERE id = ?`, id);
  assert.equal(j.status, "done"); assert.match(j.note, /buyers failed \d+×/); assert.match(j.note, /news \d/);
});
await t("timezone + daily label come from app.json", async () => {
  const tz = await import("./lib/tz.mjs");
  const app = JSON.parse((await import("node:fs")).readFileSync(new URL("./app.json", import.meta.url), "utf8"));
  assert.equal(tz.TIMEZONE, app.jobs[0].timezone);
  assert.match(tz.DAILY_LABEL, /^7am \S+/);
  assert.match(tz.todayLocal(), /^\d{4}-\d\d-\d\d$/);
});
await t("daily refresh off: job spends nothing", async () => {
  const ws = await db.workspace("acme");
  await db.update("workspaces", ws.id, { settings: { ...ws.settings, daily: false } });
  const before = calls.length;
  const id = await runner.enqueue({ ws_id: ws.id, kind: "daily", payload: { day: "off-test" } });
  await runner.runInline(id);
  const j = await db.one(`SELECT * FROM jobs WHERE id = ?`, id);
  assert.equal(j.status, "done"); assert.match(j.note, /off/); assert.equal(calls.length, before);
  assert.equal((await (await fetch(`${base}/api/busy`)).json()).busy, false);
  await db.update("workspaces", ws.id, { settings: { ...ws.settings, daily: true } });
  const on = await runner.enqueue({ ws_id: ws.id, kind: "daily", payload: { day: "on-test" } });
  assert.equal((await (await fetch(`${base}/api/busy`)).json()).busy, true);
  await runner.runInline(on);
  assert.match((await db.one(`SELECT note FROM jobs WHERE id = ?`, on)).note, /^daily: \d+ enriched, \d+ refreshed.*\$0\.\d\d/);
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
process.exit(process.exitCode || 0);
