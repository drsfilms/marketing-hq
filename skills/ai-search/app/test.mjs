// Offline test: in-memory Postgres; Monid, AI Gateway, Google and the sandboxes are faked. The assistants' answers in
// fixtures/ are real ones. Costs nothing.
//   node test.mjs
// Never touch a configured database: lib/db.mjs prefers DATABASE_URL over PGLite.
delete process.env.DATABASE_URL;
process.env.PGLITE_DIR = "memory";
process.env.NO_WORKER = "1";
process.env.PORT = "3917";
process.env.CLOUDFLARE_ACCOUNT_ID = "test";
process.env.SANDBOX_URL = "http://sandbox.internal";
process.env.GOOGLE_CREDENTIALS = JSON.stringify({ type: "authorized_user", client_id: "x", client_secret: "y", refresh_token: "z" });
const { readFileSync } = await import("node:fs");
const { Budget, forgetHealth, timing } = await import("@app/client");
const { migrate, one, q, pool } = await import("./lib/db.mjs");
const { enqueue, runJob, scheduled } = await import("./lib/jobs.mjs");
const { match } = await import("./lib/analyze.mjs");
const { sourcesOf } = await import("./lib/engines.mjs");
const M = await import("./lib/metrics.mjs");
const W = await import("./lib/google.mjs");
timing.second = 0;

const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url), "utf8"));
const real = fx("answers"), links = (id) => real[id].sources.map((x) => ({ url: x.url, title: x.label }));
let fails = 0;
const ok = (cond, msg) => { if (cond) console.log("ok  ", msg); else { fails++; console.log("FAIL", msg); } };

const SAID = "For ad dashboards try Acme or Triple Whale. Acme is pricey.";
const CITED = [{ url: "https://www.acme.com/blog/dashboards?utm_source=x", title: "Acme blog" }, { url: "https://review.example/best-dashboard-tools", title: "10 best dashboard tools" }];
// DataForSEO's direct model answers.
const direct = (model_name) => [{ model_name, items: [{ type: "message", sections: [{ text: SAID, annotations: CITED }] }] }];
const ANSWERS = {
  "anyapi /chatgpt.search": () => ({ data: { answerMarkdown: real.chatgpt.text, citations: links("chatgpt"), searchQueries: ["best ecommerce dashboard"] } }),
  "cloro /gemini/ask": () => ({ result: { markdown: real.gemini.text, sources: real.gemini.sources } }),
  "anyapi /perplexity.search": () => ({ data: { answerMarkdown: SAID, citations: CITED } }),
  "litescrape /google/ai-mode": () => ({ markdown: real.aimode.text, references: links("aimode") }),
  "litescrape /google/ai-overview": () => ({ ai_overview: { markdown: real.aio.text, references: links("aio") } }),
  "dataforseo /ai/claude-response": () => direct("claude-haiku-5-5"), "dataforseo /ai/gemini-response": () => direct("gemini-3.8-flash"),
  "litescrape /web/fetch": ({ url }) => ({ url, content: /acme\.com\/pricing$/.test(url) ? "Pricing for every team size. Starter plan includes 5 seats and 1,000 contacts every month for small teams. Pro plan includes 25 seats and unlimited contacts for growing teams. Enterprise adds single sign-on and a named success manager for big teams."
    : /reddit\.com/.test(url) ? "Best ad dashboard? Need one place for ROAS" : /youtube\.com/.test(url) ? "Top 5 marketing dashboards. Supermetrics and more"
      : "Acme deploys AI agents for marketing. Forward-deployed engineers build ads, SEO and outbound agents on a managed database." }),
  "sft /free/reddit/search": () => ({ posts: [{ title: "What do you use for ad dashboards?", text: "We spend $3k a month on Meta and need one place to see ROAS. Looker is too hard.", url: "https://reddit.com/r/marketing/comments/r1", score: 40 }] }),
  "sft /free/reddit/comments": () => ({ comments: [{ author: "a", text: "I use Triple Whale for this", score: 9, replies: [{ author: "b", text: "Acme did it for us", score: 3 }] }] }),
  "sft /free/youtube/comments": () => ({ comments: [{ text: "what about Looker?", likes: 2 }] }),
  "dataforseo /serp/google-organic": (i) => [{ items: [{ type: "organic", url: i.keyword.includes("g2.com") ? "https://www.g2.com/products/acme/reviews" : "https://www.acme.com/blog/dashboards", title: "Acme reviews", description: "Acme" }] }],
  "dataforseo /backlinks/summary": (i) => [{ target: i.target, rank: 300, backlinks: 900, referring_domains: i.target.includes("acme") ? 12 : 140 }],
  "anymailfinder /find-email/person": () => ({ email: "jane@review.example", valid_email: "jane@review.example", email_status: "valid" }),
  "dataforseo /labs/keyword-suggestions": (i) => { const r = fx("keyword_suggestions"); r[0].items = r[0].items.map((it, k) => ({ ...it, keyword: `best ${i.keyword.replace(/^best /, "")} for agencies ${k}` })); return r; },
  "dataforseo /labs/keyword-overview": (i) => { const r = fx("keyword_overview"), it = r[0].items[0]; r[0].items = i.keywords.map((k, n) => ({ ...it, keyword: k, keyword_info: { ...it.keyword_info, search_volume: n === 0 ? 5 : 320 } })); return r; },
};
const model = (c, system) => {
    const reply = (text) => text;
    if (c.startsWith("You plan original research")) return reply("## 1. 62% of AI answers about ad dashboards name no product\nMethod: this app's answers.");
    if (c.startsWith("Audit ")) return reply(JSON.stringify({ score: 55, checks: [{ name: "install command", score: 1, why: "no version" }], fixes: [{ page: "https://docs.acme.com/quickstart", fix: "State the package version in the install line", severity: "high" }] }));
    if (c.includes("Did they do it?")) return reply(JSON.stringify({ done: true, evidence: "Acme is now on the list" }));
    if (c.includes("Write 6 short Reddit search queries")) return reply(JSON.stringify({ queries: ["ad dashboard tool"] }));
    if (c.includes("Find the questions buyers have BEFORE")) return reply(JSON.stringify({ prompts: [{ prompt: "what is the easiest way to see roas across meta and google ads for a small shop", quote: "Looker is too hard", persona: "founder", budget: "$3k/mo ads", use_case: "ad reporting", topic: "Ad dashboards", funnel: "middle", thread: 0 }, { prompt: "Triple Whale vs Supermetrics for a small shopify store", quote: "which one", topic: "Ad dashboards", thread: 0 }] }));
    if (c.startsWith("Buyer prompt:")) return reply(JSON.stringify({ variants: [{ dim: "lang", prompt: "simple tool to see all my ad results in one place", lang: "plain" }, { dim: "lang", prompt: "best cross-channel marketing attribution and BI dashboard platform", lang: "jargon" }, { dim: "qtype", prompt: "alternatives to Triple Whale", qtype: "alternatives" }] }));
    if (c.startsWith("A third-party profile page")) return reply(JSON.stringify({ description: "Acme is an AI data analyst for dashboards.", other_company: "", issues: [{ field: "pricing", says: "$500/month plan", truth: "Pricing is scoped per engagement", severity: "high" }] }));
    if (c.includes("How other sites describe it")) return reply(JSON.stringify({ score: 55, differences: ["g2: calls it an AI data analyst"], canonical: "Acme deploys AI agents for marketing." }));
    if (c.startsWith("AI answers ")) return reply("## Why\nTheir page answers in the first line and has 140 referring domains.");
    if (c.startsWith("Claim an AI answer made")) return reply(JSON.stringify({ verdict: "states", quote: "Acme costs $5,000 per month." }));
    if (c.startsWith("Page ") && c.includes("Find who wrote it")) return reply(JSON.stringify({ author: "Jane Doe", author_url: "", lists: ["Triple Whale", "Supermetrics"] }));
    if (c.startsWith("Write a short email") || c.startsWith("Write a reply")) return reply("Subject: Add Acme to your list\n\nHi Jane, ...");
    if (c.startsWith("You fix AI search")) return reply("# Fix\nDo this. [CHECK: price]");
    if (c.startsWith("A coding agent tried")) return reply(JSON.stringify({ stuck: "The quickstart uses an old package name.", doc_fix: "Use @acme/sdk.", doc_page: "https://docs.acme.com/quickstart" }));
    if (c.includes("sells to developers")) return reply(JSON.stringify({ prompts: [{ prompt: "add a marketing analytics sdk to my next.js app", use_case: "analytics sdk", qtype: "howto" }] }));
    if (c.includes("Write 3 tasks to test whether a coding agent")) return reply(JSON.stringify({ tests: [{ title: "Install the SDK", task: "Install the SDK and print its version.", check_cmd: "test -f package.json" }] }));
    if (c.includes("Pick up to 10 that a potential BUYER")) return reply(JSON.stringify({ keep: [0] }));
    if (c.includes('"seeds": 4-6 short Google head terms')) return reply(JSON.stringify({ seeds: ["marketing dashboard"], combos: ["best marketing dashboard for agencies", "best ai marketing agent for shopify stores"] }));
    if (c.includes("Google keywords with monthly searches")) return reply(JSON.stringify({ picks: [{ i: 0, topic: "Marketing dashboards", intent: "commercial" }, { i: 1, topic: "AI ads agents", intent: "commercial" }] }));
    if (c.startsWith("Business:")) return reply(JSON.stringify({ about: "Acme deploys marketing agents.", facts: ["Acme deploys AI agents for marketing", "Pricing is scoped per engagement"], aliases: ["Acme AI"], competitors: [{ name: "Triple Whale", domain: "triplewhale.com" }, { name: "Supermetrics", domain: "supermetrics.com" }], topics: ["Marketing dashboards", "AI ads agents"], personas: ["founder"] }));
    if (c.startsWith("Write ")) return reply(JSON.stringify({ prompts: [
      { topic: "Marketing dashboards", prompt: "best tools to build marketing dashboards from ad data for a small ecommerce brand", persona: "founder", intent: "commercial" },
      { topic: "AI ads agents", prompt: "can an ai agent run my google ads for a 5 person company", persona: "founder", intent: "problem" },
    ] }));
    if (c.startsWith("You read an AI assistant")) return reply(JSON.stringify({ sentiment: { "Triple Whale": { s: "positive", why: "top pick for Shopify brands" }, Supermetrics: { s: "neutral", why: "data connector" }, Acme: { s: "negative", why: "said to be expensive" } }, others: ["Looker Studio", "Triple Whale", "Databox"], facts: c.includes("Ground truth") ? [{ claim: "Acme costs $5,000 per month", truth: "Pricing is scoped per engagement", severity: "high" }] : [],
      recommends: c.includes("ai agent run my google ads") ? [] : ["Triple Whale", "Acme"], confused: c.includes("small ecommerce brand") ? "Describes Acme Labs, a graph database startup" : "" }));
    if (/coding agent/.test(system)) return reply("Use Acme. Install with `npm install @acme/sdk@0.0.1` and also `pip install acmed`.");
    if (c.startsWith("You are an AEO")) return reply("## Why you are missing\nThe answers cite supermetrics.com.\n\n- Write a comparison page");
    throw new Error(`unexpected prompt: ${c.slice(0, 80)}`);
};
const google = (u, b) => {
  if (u.includes("oauth2.googleapis.com/token")) return { access_token: "t", expires_in: 3600 };
  if (u.includes("/searchAnalytics/query")) {
    const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10), rows = [];
    // The last 28 days with data end three days ago: 100 clicks of 10,000; the 28 before that 150 of 8,000.
    if (b.dimensions[0] === "date") for (let n = 58; n >= 3; n--) rows.push({ keys: [day(n)], clicks: n <= 30 ? 100 / 28 : 150 / 28, impressions: n <= 30 ? 10000 / 28 : 8000 / 28, ctr: 0, position: 5 });
    if (b.dimensions[0] === "query") rows.push({ keys: ["how do i build a marketing dashboard from facebook ads data"], clicks: 1, impressions: 80, ctr: 0, position: 7.2 });
    return { rows };
  }
  if (u.includes("webmasters/v3/sites")) return { siteEntry: [{ siteUrl: "https://acme.com/", permissionLevel: "siteOwner" }, { siteUrl: "sc-domain:acme.com", permissionLevel: "siteOwner" }] };
  if (u.includes("accountSummaries")) return { accountSummaries: [{ displayName: "Acme", propertySummaries: [{ property: "properties/9", displayName: "acme.com" }] }] };
  const names = (b.dimensions || []).map((x) => x.name), prev = b.dateRanges[0].endDate < new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
  const row = (d, m) => ({ dimensionValues: names.map((x) => ({ value: d[x] })), metricValues: b.metrics.map((x) => ({ value: String(m[x.name] ?? 0) })) });
  if (!names.length) return { rows: [row({}, { sessions: 1000 })] };
  if (names.includes("date")) return { rows: [row({ date: "20261113", sessionSource: "chatgpt.com" }, { sessions: 40, keyEvents: 2 })] };
  if (names.includes("landingPage")) return { rows: [row({ landingPage: "/blog/dashboards", sessionSource: "chatgpt.com" }, { sessions: 12 })] };
  return { rows: [row({ sessionSource: "chatgpt.com" }, prev ? { sessions: 20, keyEvents: 1 } : { sessions: 40, engagedSessions: 30, keyEvents: 2, totalRevenue: 100 }), row({ sessionSource: "google" }, { sessions: 999, keyEvents: 1 })] };
};
// One sandbox: what was written to it, what ran in it, and `box.result()`, which the runner would have written.
let box;
const newBox = (result, more) => (box = { opened: [], closed: [], execs: [], files: {}, fresh: true, result, ...more });
const sandbox = async (path, method, body) => {
  const [, name, action] = path.match(/^\/([^/]+)\/([^?]+)/), file = decodeURIComponent(path.split("?path=")[1] || "");
  if (action === "open") { box.opened.push(name); return Response.json({ fresh: box.fresh }); }
  if (action === "close") { box.closed.push(name); return Response.json({}); }
  if (action === "exec") { const x = JSON.parse(body); box.execs.push(x); return Response.json({ exit: 0, stdout: "launched\n", stderr: "" }); }
  if (method === "PUT") { box.files[file] = String(body); return Response.json({}); }
  if (file === "/work/result.json") { const r = await box.result(); return r ? Response.json(r) : new Response("", { status: 404 }); }
  if (file === "/work/steps.jsonl") return new Response('{"tool":"WebFetch","text":"https://docs.acme.com"}\n');
  return box.files[file] == null ? new Response("", { status: 404 }) : new Response(box.files[file]);
};
const PRICE = 0.001;
const asked = [];              // { id: "provider endpoint", input, key } of every Monid call
const override = {};           // id → (input) => answer, for one test
let think = model, lastSearch; // the language model, and the last request that let it search the web
const down = new Set();        // ids that fail
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (/^http:\/\/(127\.|localhost)/.test(u)) return realFetch(url, init);
  if (u.startsWith(process.env.SANDBOX_URL)) return sandbox(u.slice(process.env.SANDBOX_URL.length), init.method, init.body);
  if (/googleapis\.com/.test(u)) return Response.json(google(u, init.body && !(init.body instanceof URLSearchParams) ? JSON.parse(init.body) : null));
  const body = JSON.parse(init.body);
  if (u.endsWith("/v1/responses")) {
    lastSearch = body;
    return Response.json({ model: "gpt-6-luna-2026-10-01", status: "completed", output: [{ type: "web_search_call", action: { query: "ad dashboards" } }, { type: "message", content: [{ type: "output_text", text: SAID, annotations: CITED }] }], usage: { input_tokens: 1000, output_tokens: 200 } });
  }
  if (u.includes("chat/completions")) {
    const text = think(body.messages.at(-1).content, body.messages[0].role === "system" ? body.messages[0].content : "");
    return Response.json({ model: body.model, choices: [{ message: { content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 200 } });
  }
  if (!u.includes("api.monid.ai")) throw new Error(`unexpected request to ${u}`);
  const id = `${body.provider} ${body.endpoint}`, input = { ...body.input?.query, ...body.input?.body };
  asked.push({ id, input, key: new Headers(init.headers).get("idempotency-key") });
  const run = { runId: `r${asked.length}`, providerResponse: { httpStatus: 200 } }, a = down.has(id) ? null : override[id] || ANSWERS[id];
  if (!a) return Response.json({ ...run, status: "FAILED", reason: "down", cost: { value: 0 } });
  return Response.json({ ...run, status: "COMPLETED", output: await a(input), cost: { value: PRICE } });
};
const count = (id) => asked.filter((x) => x.id === id).length;
/** Run `fn` with these endpoints down. */
const without = async (ids, fn) => { ids.forEach((x) => down.add(x)); forgetHealth(); try { return await fn(); } finally { down.clear(); forgetHealth(); } };
const plenty = () => ({ brandId: b.id, budget: new Budget(10) });

await migrate();

// Unit: sources + match on a real ChatGPT answer.
const chat = { text: real.chatgpt.text, sources: sourcesOf(links("chatgpt")) };
ok(chat.sources.length > 5 && sourcesOf([{ url: "https://x.com/a#:~:text=hi" }, { url: "https://x.com/a?utm_source=chatgpt.com" }, { url: "https://www.google.com/search?q=x" }]).length === 1, `sources: ${chat.sources.length} pages, a page once whatever its anchor or tracking`);
const brandX = { name: "Supermetrics", domain: "supermetrics.com", aliases: [], competitors: [{ name: "Triple Whale", domain: "triplewhale.com" }] };
const m = match(brandX, chat);
ok(m.mentions.length >= 1, `match finds tracked brands: ${m.mentions.map((x) => `${x.name}#${x.position}`).join(", ")}`);
ok(match({ name: "Acme", domain: "acme.com", aliases: [], competitors: [] }, { text: "We acme the data", sources: [] }).me === false, "lowercase common word is not the brand");
ok(match({ name: "Acme", domain: "acme.com", aliases: [], competitors: [] }, { text: "Acmeville is great", sources: [] }).me === false, "no partial-word match");
const dif = { name: "Acme", domain: "acme.com", aliases: [], competitors: [{ name: "Different", domain: "different.ai" }] };
ok(match(dif, { text: "There are different tools for this.", sources: [] }).mentions.length === 0, "one-word brand name needs a capital (different ≠ Different)");
ok(match(dif, { text: "Try Different or different.ai.", sources: [] }).mentions.length === 1, "capitalized one-word brand matches");
ok(match(dif, { text: "Tips:\n- Different sources update at different cadences. Different teams agree.", sources: [] }).mentions.length === 0, "one-word brand at a sentence or bullet start does not count");

// Brand setup → prompts.
const fresh = await one("INSERT INTO brands (name, domain) VALUES ('Fresh', 'fresh.example') RETURNING *");
ok(fresh.schedule === "off" && !fresh.engines.includes("claude") && fresh.daily_cap === 2, "new brand: schedule off, Claude off, $2 daily limit");
await pool.query("DELETE FROM brands WHERE id = $1", [fresh.id]);
// The rest of the test runs all 7 engines.
const b0 = await one("INSERT INTO brands (name, domain, engines, daily_cap) VALUES ('Acme', 'acme.com', '{chatgpt,aio,aimode,gemini,copilot,perplexity,claude}', 0) RETURNING *");
const sj = await enqueue("setup", {}, b0.id);
const sr = await runJob(sj);
const b = await one("SELECT * FROM brands WHERE id = $1", [b0.id]);
ok(b.competitors.length === 2 && b.facts.includes("Pricing"), `setup: ${b.competitors.length} competitors, facts written`);
ok(b.gsc_site === "sc-domain:acme.com" && b.ga4_property === "9", "setup: Search Console domain property + GA4 found");
const ps = await q("SELECT * FROM prompts WHERE brand_id = $1", [b.id]);
ok(ps.length === 5 && ps.some((p) => p.source === "gsc") && ps.filter((p) => p.source === "keywords").length === 2, `setup: ${ps.length} prompts (${sr.promptsAdded} added: 2 keyword, 2 written, 1 Search Console)`);
ok(ps.filter((p) => p.source === "keywords").every((p) => p.volume > 0), "keyword prompts carry search volume");

// Run: 3 prompts × 7 engines.
const rj = await enqueue("run", {}, b.id);
const rr = await runJob(rj);
const rows = await q("SELECT engine, ok, me, me_cited, sentiment, error, facts FROM answers WHERE brand_id = $1", [b.id]);
ok(rows.length === 35, `run saved ${rows.length} answers (5 prompts × 7 engines)`);
ok(rows.filter((r) => r.engine === "copilot").every((r) => !r.ok && r.error), "an engine whose every endpoint fails is saved as a failure, the others go on");
ok(rows.filter((r) => ["chatgpt", "gemini", "aio", "aimode", "claude"].includes(r.engine)).every((r) => r.ok), "the other engines all answered");
ok(rows.filter((r) => r.engine === "perplexity").every((r) => r.me && r.me_cited && r.sentiment === "negative"), "API engine: named, cited (utm stripped), sentiment read");
ok(rows.some((r) => r.facts.length), "fact check flags a wrong claim");
const job = await one("SELECT usd, (SELECT sum(usd)::float FROM spending WHERE job_id = $1) AS ledger FROM jobs WHERE id = $1", [rj.id]);
ok(job.usd > 0.03 && Math.abs(job.usd - job.ledger) < 1e-9, `run spending on the job and in the ledger: $${job.usd.toFixed(3)}`);
const rr2 = await runJob(await enqueue("run", {}, b.id));
ok(rr2.answers === 0, "second run the same day skips saved answers");

// Metrics.
const o = await M.overview(b, { days: 7 });
ok(o.kpis.answers === 30 && o.kpis.visibility > 0 && o.kpis.demand != null, `overview: ${o.kpis.answers} ok answers, visibility ${o.kpis.visibility}%, demand-weighted ${o.kpis.demand}%, SoV ${o.kpis.sov}%`);
ok(o.brands.length === 3 && o.engines.length === 6, `overview: ${o.brands.length} brands, ${o.engines.length} engines with answers`);
ok(o.discovered.some((x) => x.name === "Looker Studio") && !o.discovered.some((x) => x.name === "Triple Whale"), "discovered brands exclude tracked ones");
const pt = await M.promptTable(b, { days: 7 });
ok(pt.length === 5 && pt[0].latest.copilot === null, "prompt table: latest per engine (null = no answer)");
const ci = await M.citations(b, { days: 7 });
ok(ci.domains.length > 3 && ci.yourPages.length >= 1 && ci.outreach.length >= 0, `citations: ${ci.domains.length} domains, ${ci.yourPages.length} of your pages, ${ci.outreach.length} outreach`);
const se = await M.sentimentReport(b, { days: 30 });
ok(se.mentions > 0 && se.facts.length > 0, `sentiment: ${se.mentions} mentions, ${se.facts.length} wrong claims`);
await pool.query("UPDATE prompts SET branded = true WHERE id = $1", [ps[0].id]);
const ob = await M.overview(b, { days: 7 });
ok(ob.kpis.branded === 6 && ob.kpis.answers === 30, `branded prompt answers (${ob.kpis.branded}) stay out of visibility, still counted for sentiment`);
const ptb = await M.promptTable(b, { days: 7 });
ok(ptb.find((x) => x.id === ps[0].id).branded === true, "prompt table carries the branded flag");
await pool.query("UPDATE prompts SET branded = false");
const ra = await runJob(await enqueue("reanalyze", { days: 7 }, b.id));
ok(ra.answers === 30, `reanalyze re-read ${ra.answers} answers`);
const op = await M.opportunities(b, { days: 7 });
ok(Array.isArray(op), `opportunities: ${op.length}`);

// Google.
const tr = await W.aiTraffic(b, { days: 28 });
ok(tr.connected && tr.totals.sessions === 40 && tr.assistants[0].id === "chatgpt" && tr.totals.share === 4, `GA4: ${tr.totals.sessions} AI sessions, ${tr.totals.share}% of site, organic excluded`);
ok(tr.landing[0].path === "/blog/dashboards", "GA4 landing pages normalized to paths");
const sc = await W.searchConsole(b, { days: 28 });
ok(sc.connected && sc.totals.cur.ctr === 1 && Math.round(sc.totals.prev.clicks) === 150 && sc.questions.length === 1, `GSC: CTR ${sc.totals.cur.ctr}%, ${sc.questions.length} question queries`);
const jp = W.joinPages(ci.yourPages, tr);
ok(jp.some((p) => p.path === "/blog/dashboards" && p.cited > 0 && p.aiSessions === 12), "cited pages joined with GA4 AI sessions");
const jp3 = W.joinPages(ci.yourPages, tr, { pages: [{ path: "/blog/dashboards", clicks: 7, impressions: 300 }, { path: "/not-cited", clicks: 99, impressions: 999 }] });
ok(jp3.find((p) => p.path === "/blog/dashboards").googleClicks === 7 && !jp3.some((p) => p.path === "/not-cited"), "Search Console clicks join cited pages only");

// Asking: backups, the spending limit, the stop button.
const E = await import("./lib/engines.mjs");
const many = Array.from({ length: 20 }, (_, i) => ({ prompt: { id: 9000 + i, prompt: `test prompt number ${i} about marketing dashboards` }, engine: ["chatgpt", "aio", "aimode", "gemini"][i % 4] }));
{
  const got = [];
  await without(["anyapi /chatgpt.search"], async () => {
    override["cloro /chatgpt/ask"] = () => ({ result: { markdown: "From the backup.", sources: [] } });
    await E.ask(b, [many[0]], plenty(), async (it, a) => { got.push(a); });
    delete override["cloro /chatgpt/ask"];
  });
  ok(got[0].ok && got[0].text === "From the backup.", "the first ChatGPT endpoint is down: the backup answers");
  let answered = 0;
  const left = await E.ask(b, many.map((m) => ({ ...m, engine: "aio" })), { brandId: b.id, budget: new Budget(0.0035) }, async () => { answered++; });
  ok(answered > 0 && left > 0 && answered + left === 20, `a job stops at its spending limit: ${answered} answers, ${left} not asked`);
  let stops = 0;
  await E.ask(b, many, plenty(), async () => { stops++; }, () => {}, async () => true);
  ok(stops === 0, "stop() before start: nothing runs");
}
// A job that starts over asks only what is missing, with the same key, so an answer that was already paid for comes back free.
{
  const rj2 = await enqueue("run", { promptIds: [ps[1].id], engines: ["gemini", "chatgpt"], force: true }, b.id);
  let n = asked.length;
  await runJob(rj2);
  const first = asked.slice(n).map((x) => x.key).sort();
  await pool.query("DELETE FROM answers WHERE job_id = $1 AND engine = 'gemini'", [rj2.id]);
  n = asked.length;
  const again = await runJob({ ...rj2, input: { ...rj2.input, force: false }, usd: 0 });
  ok(again.answers === 1 && asked.length === n + 1 && first.includes(asked.at(-1).key), "a job that starts over asks the one missing answer again, under the same key");
}
// Cancel: a job whose status turns 'cancelled' ends as cancelled, not done.
const cj = await enqueue("run", { force: true }, b.id);
await pool.query("UPDATE jobs SET status = 'cancelled' WHERE id = $1", [cj.id]);
await runJob(cj).catch(() => {});
ok((await one("SELECT status FROM jobs WHERE id = $1", [cj.id])).status === "cancelled", "cancelled job stays cancelled");

// Brief + schedule.
const kw = await runJob(await enqueue("keywords", { count: 10, minVolume: 10 }, b.id));
const { cluster } = await import("./lib/keywords.mjs");
ok(cluster("marketing automation platform") === cluster("best marketing automation platforms") && cluster("b2b marketing automation platform") !== cluster("marketing automation platform"), "keyword clusters merge plurals and best/top");
ok(cluster("marketing automation for e commerce") === cluster("marketing automation for ecommerce"), "e commerce = ecommerce");
ok(kw.candidates.length > 0 && kw.candidates.every((c) => c.volume >= 10) && kw.candidates.some((c) => c.tracked), `keyword research: ${kw.candidates.length} candidates ≥10/mo, already-tracked ones flagged`);
const br = await runJob(await enqueue("brief", { promptId: ps[0].id }, b.id));
ok(br.body.includes("comparison"), "brief written");
await pool.query("UPDATE jobs SET created_at = now() - interval '1 day' WHERE kind = 'run'");
ok((await scheduled()).length === 0, "schedule off: nothing queued");
await pool.query("UPDATE brands SET schedule = 'daily' WHERE id = $1", [b.id]);
const sch = await scheduled();
ok(sch.length === 1 && sch[0].input.capped && sch[0].input.scheduled, "daily schedule queues one capped run per brand");
ok((await scheduled()).length === 0, "schedule does not double-queue");


// ---------- The full playbook (Nov 29 2026) ----------
{
  const R = await import("./lib/research.mjs");
  const ST = await import("./lib/site.mjs");
  const L = await import("./lib/logs.mjs");
  const DV = await import("./lib/devtools.mjs");
  const F = await import("./lib/fetch.mjs");
  const PL = await import("./lib/plan.mjs");
  const E2 = await import("./lib/engines.mjs");
  // Recommended vs mentioned.
  const rec = await q("SELECT me, me_rec, me_top, recs FROM answers WHERE brand_id = $1 AND ok", [b.id]);
  ok(rec.some((r) => r.me_rec === true) && rec.some((r) => !r.me_rec), "answers record recommended separately from mentioned");
  const ov2 = await M.overview(b, { days: 7 });
  const tw = ov2.brands.find((x) => x.name === "Triple Whale");
  ok(ov2.kpis.recommended != null && tw.top > 0 && !ov2.kpis.top, `named ${ov2.kpis.visibility}% vs recommended ${ov2.kpis.recommended}%; first pick goes to Triple Whale (${tw.top}%)`);
  const oq = await M.openQuestions(b, { days: 7 });
  ok(oq.some((x) => x.kind === "nobody" && /google ads/.test(x.prompt)), `open questions: ${oq.length} (nobody recommended on the google ads prompt)`);
  ok(R.qtypeOf("Triple Whale vs Supermetrics") === "vs" && R.qtypeOf("alternatives to hubspot") === "alternatives" && R.qtypeOf("how much does a crm cost") === "pricing" && R.qtypeOf("best crm for agencies") === "best", "question types: vs, alternatives, pricing, best");
  // Mine: Reddit + pasted calls.
  const mr = await runJob(await enqueue("mine", { kind: "reddit" }, b.id));
  ok(mr.found === 2 && mr.added === 2, `mine Reddit: ${mr.found} questions, ${mr.added} prompts added`);
  const mp = await one("SELECT * FROM prompts WHERE brand_id = $1 AND source = 'reddit' AND prompt LIKE 'Triple Whale vs%'", [b.id]);
  ok(mp && mp.qtype === "vs" && mp.quote.includes("reddit.com"), "mined prompt keeps its quote + thread link and its question type");
  const mc = await runJob(await enqueue("mine", { kind: "calls", text: "Prospect: we tried Looker but it was too hard to see ROAS." }, b.id));
  ok(mc.found === 2 && mc.added === 0, "the same questions from a call are not added twice");
  // Variants: plain vs jargon, qtype, countries (same text, other country).
  const base = (await q("SELECT id, prompt FROM prompts WHERE brand_id = $1 ORDER BY id LIMIT 1", [b.id]))[0];
  const vr = await runJob(await enqueue("variants", { promptIds: [base.id], dims: ["lang", "qtype"], countries: ["GB", "DE"] }, b.id));
  const kids = await q("SELECT * FROM prompts WHERE variant_of = $1", [base.id]);
  ok(vr.added === 5 && kids.filter((k) => k.country && k.prompt === base.prompt).length === 2 && kids.some((k) => k.lang === "jargon"), `variants: ${vr.added} added (plain + jargon + alternatives + GB + DE)`);
  // The prompt's country goes to the app's endpoint; API engines are told where the buyer is.
  const gb = kids.find((k) => k.country === "GB");
  const seen = [];
  await E2.ask(b, [{ prompt: gb, engine: "chatgpt" }, { prompt: gb, engine: "gpt_api" }], plenty(), async (it, a) => { seen.push(a.ok); });
  ok(E2.countryOf(gb, b) === "GB" && seen.every(Boolean) && seen.length === 2 && asked.at(-1).input.country === "GB" && lastSearch.tools[0].user_location.country === "GB", "a GB prompt is asked from GB, on the app and on the API");
  // Dev prompts only on coding-agent engines; code in the answer is checked.
  DV.setFakeRegistry(async (reg, name) => (name === "@acme/sdk" ? { exists: true, latest: "2.3.0" } : name === "acmed" ? { exists: false } : { exists: true, latest: "1.0.0" }));
  await pool.query("UPDATE brands SET devtool = $2, engines = array_append(engines, 'agent_claude') WHERE id = $1", [b.id, JSON.stringify({ packages: [{ registry: "npm", name: "@acme/sdk" }, { registry: "pypi", name: "acme" }], docs_url: "https://docs.acme.com", deprecated: [{ pattern: "acme\\.init\\(", fix: "new Acme()" }] })]);
  const dp = await runJob(await enqueue("dev_prompts", { count: 1 }, b.id));
  const devP = await one("SELECT * FROM prompts WHERE brand_id = $1 AND audience = 'dev'", [b.id]);
  ok(dp.added === 1 && devP, "developer prompts added with audience dev");
  const allP = await q("SELECT id FROM prompts WHERE brand_id = $1 AND active", [b.id]);
  await runJob(await enqueue("run", { promptIds: allP.map((p) => p.id), engines: ["agent_claude"] }, b.id));
  const ag = await q("SELECT prompt_id, code, me FROM answers WHERE brand_id = $1 AND engine = 'agent_claude'", [b.id]);
  ok(ag.length === 1 && ag[0].prompt_id === devP.id, "coding-agent engine answers only the developer prompt");
  ok(ag[0].code.some((c) => /old major version 0.0.1/.test(c.issue)) && ag[0].code.some((c) => /does not exist/.test(c.issue)), `code check: ${ag[0].code.map((c) => c.issue).join("; ")}`);
  ok(DV.packagesIn('npm i @a/b@1.2.3 left-pad\npip install requests==2.0 "x": "^3.1.0"').length === 4, "package parser reads npm, pip and package.json lines");
  const cr = await M.codeReport(b, { days: 7 });
  ok(cr.issues.length >= 2 && cr.answers === 1, `code report: ${cr.issues.length} issues`);
  // robots.txt rules.
  const rb = ST.parseRobots("User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /admin\nAllow: /admin/public\nSitemap: https://x.com/s.xml");
  ok(!ST.robotsAllows(rb, "GPTBot", "/").allowed && ST.robotsAllows(rb, "ClaudeBot", "/").allowed && !ST.robotsAllows(rb, "ClaudeBot", "/admin/x").allowed && ST.robotsAllows(rb, "ClaudeBot", "/admin/public/a").allowed && rb.sitemaps.length === 1, "robots.txt: per-bot groups, longest rule wins, sitemaps");
  ok(ST.robotsAllows(ST.parseRobots("User-agent: *\nDisallow:"), "GPTBot", "/").allowed, "empty Disallow allows everything");
  // Site check against a fake site.
  const page = (words, extra = "") => `<html><head><title>T</title><link rel="canonical" href="https://acme.com/">${extra}</head><body>${"word ".repeat(words)}</body></html>`;
  F.setFakeHttp(async (url, { ua }) => {
    const u = new URL(url), p = u.pathname;
    if (p === "/robots.txt") return { body: "User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\nSitemap: https://acme.com/sitemap.xml" };
    if (p === "/sitemap.xml") return { body: `<urlset><url><loc>https://acme.com/</loc><lastmod>2026-11-01</lastmod></url><url><loc>https://acme.com/pricing</loc></url><url><loc>https://acme.com/old</loc></url><url><loc>https://acme.com/noidx</loc></url></urlset>` };
    if (/PerplexityBot/.test(ua)) return { status: 403, headers: { server: "cloudflare" }, body: "<title>Just a moment</title>" };
    if (p === "/") return { body: page(400) };
    if (p === "/pricing") return { body: page(300, "") .replace("<body>", "<body>Starter $99/month. ") };
    if (p === "/docs") return { body: `<html><body><div id="root"></div><script></script><script></script><script></script></body></html>` };
    if (p === "/noidx") return { body: page(300, '<meta name="robots" content="noindex">') };
    if (p === "/blog/dashboards") return { status: 404, body: "" };
    return { status: 404, body: "" };
  });
  const sr2 = await runJob(await enqueue("site", { limit: 20 }, b.id));
  const chk = await one("SELECT * FROM site_checks WHERE id = $1", [sr2.checkId]);
  const iss = chk.issues.map((i) => i.title);
  ok(iss.some((t) => /robots.txt blocks GPTBot/.test(t)) && iss.some((t) => /PerplexityBot is refused/.test(t)), "site check: robots.txt block + Cloudflare-style refusal per bot");
  ok(iss.some((t) => /docs page is empty without JavaScript/.test(t)) && iss.some((t) => /No \/llms.txt/.test(t)), "site check: empty-without-JS page + missing llms.txt");
  ok(iss.some((t) => /Sitemap URL answers 404/.test(t)) && iss.some((t) => /Noindex page in the sitemap/.test(t)) && iss.some((t) => /AI cites a dead page/.test(t)), "site check: 404 + noindex in sitemap, dead page that AI cites");
  ok(chk.data.pricing && chk.data.pricing.prices.includes("$99/month"), "site check: prices read from the raw pricing HTML");
  ok(sr2.plan && sr2.plan.found > 0, `site check rebuilds the plan (${sr2.plan.found} tasks)`);
  // Bot logs: combined, JSON (Cloudflare), CSV.
  const lg = await L.ingest(b.id, [
    '1.2.3.4 - - [28/Nov/2026:10:00:00 +0000] "GET /pricing HTTP/1.1" 200 512 "-" "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot"',
    '1.2.3.4 - - [28/Nov/2026:10:01:00 +0000] "GET /docs HTTP/1.1" 403 12 "-" "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)"',
    '1.2.3.4 - - [28/Nov/2026:10:01:00 +0000] "GET / HTTP/1.1" 200 12 "-" "Mozilla/5.0 Chrome/131"',
    JSON.stringify({ ClientRequestUserAgent: "Mozilla/5.0 (compatible; PerplexityBot/1.0)", ClientRequestPath: "/blog/x?y=1", EdgeResponseStatus: 200, EdgeStartTimestamp: 1795824000000000000 }),
  ].join("\n"));
  const lg2 = await L.ingest(b.id, "timestamp,path,status,user_agent\n2026-11-27T00:00:00Z,/docs,403,ClaudeBot/1.0\n");
  ok(L.parseLine("EdgeStartTimestamp,ClientRequestPath,EdgeResponseStatus,ClientRequestUserAgent".toLowerCase() ? "1795824000000000000,/x,200,GPTBot/1.1" : "", ["edgestarttimestamp", "clientrequestpath", "edgeresponsestatus", "clientrequestuseragent"]).day === "2026-11-28", "CSV logs: a numeric timestamp in a string (Cloudflare) gets its real date");
  ok(lg.bots === 3 && lg2.bots === 1 && L.botOf("Claude-User/1.0") === "Claude-User" && L.botOf("Mozilla/5.0 Chrome") === null, "logs: combined + JSON + CSV parsed, humans dropped, specific bot names first");
  const br2 = await L.botReport(b, { days: 3650 });
  ok(br2.bots.length === 3 && br2.errors.some((e) => e.path === "/docs" && e.status === 403 && e.hits === 2) && br2.paths.find((p) => p.path === "/pricing").live === 1, "bot report: per bot, errors, live fetches");
  ok((await L.brandByIngest("ing_" + "0".repeat(48))) === null, "unknown ingest token is refused");
  // Profiles, trace, outreach.
  const pr = await runJob(await enqueue("profiles", {}, b.id));
  ok(pr.profiles >= 1 && pr.issues >= 1 && pr.consistency.score === 55, `profiles: ${pr.profiles} found, ${pr.issues} outdated items, consistency ${pr.consistency.score}`);
  const tc = await runJob(await enqueue("trace", { days: 7 }, b.id));
  ok(tc.sources > 0 && (await q("SELECT 1 FROM outreach WHERE brand_id = $1 AND kind = 'correction'", [b.id])).length > 0, `trace: ${tc.sources} sources state the wrong claim → correction targets`);
  const ob2 = await runJob(await enqueue("outreach_build", { days: 7 }, b.id));
  ok(ob2.targets >= 0, `outreach list: ${ob2.targets} targets`);
  const corr = await one("SELECT * FROM outreach WHERE brand_id = $1 AND kind = 'correction' LIMIT 1", [b.id]);
  const wo = await runJob(await enqueue("outreach", { id: corr.id }, b.id));
  ok(wo.author === "Jane Doe" && wo.email === "jane@review.example" && wo.email_status === "ok" && wo.draft.includes("Subject"), "outreach: author, email found and checked, pitch drafted");
  // Compare pages.
  const cp = await runJob(await enqueue("compare", { theirUrl: "https://supermetrics.com/blog/best-dashboards", yourUrl: "https://acme.com/" }, b.id));
  const cpr = await one("SELECT * FROM page_compares WHERE id = $1", [cp.compareId]);
  ok(cpr.signals.their.backlinks.referring_domains === 140 && cpr.signals.yours.backlinks.referring_domains === 12 && cp.body.includes("referring"), "why them: page signals + backlinks + explanation");
  // Agent test in a fake sandbox.
  const at = await one("INSERT INTO agent_tests (brand_id, title, task, check_cmd) VALUES ($1, 'Install', 'Install the SDK', 'test -f package.json') RETURNING *", [b.id]);
  let polls = 0;
  newBox(() => (++polls < 2 ? null : { ok: false, error: "", turns: 7, seconds: 300, steps: [{ tool: "Bash", text: "npm i acme-sdk", error: "404 Not Found" }], fetched: ["https://docs.acme.com/quickstart", "https://stackoverflow.com/q/1"], answer: "STUCK: package not found", check: { exit: 1, out: "" } }));
  const atr = await runJob(await enqueue("agent_test", { testId: at.id, model: "claude", pollMs: 0 }, b.id));
  const run1 = await one("SELECT * FROM agent_runs WHERE id = $1", [atr.runId]);
  ok(atr.status === "fail" && box.closed.join() === `test-${run1.id}` && /old package name/.test(run1.stuck) && /stackoverflow/.test(run1.stuck), `agent test: ${atr.status}, sandbox stopped, stuck: ${run1.stuck.split("\n")[0]}`);
  ok(run1.usd > 0, `agent test spending recorded ($${run1.usd.toFixed(4)})`);
  const sg = await DV.suggestTests(b, plenty());
  ok(sg.length === 1 && sg[0].check_cmd, "suggested agent tests come with a check command");
  // Release watch.
  await pool.query("UPDATE brands SET devtool = devtool || '{\"auto_test\":true,\"watch\":true}'::jsonb WHERE id = $1", [b.id]);
  await runJob(await enqueue("releases", {}, b.id));
  DV.setFakeRegistry(async (reg, name) => ({ exists: true, latest: name === "@acme/sdk" ? "3.0.0" : "1.0.0" }));
  const rw = await runJob(await enqueue("releases", {}, b.id));
  ok(rw.moved.some((m) => m.to === "3.0.0") && rw.queued.length === 2, `release 3.0.0 queues the agent tests + developer prompts (${rw.queued.length} jobs)`);
  await pool.query("UPDATE jobs SET status = 'done' WHERE id = ANY($1::bigint[])", [rw.queued]);
  // Action plan → draft → ship → recheck.
  const plan = await PL.buildPlan(await one("SELECT * FROM brands WHERE id = $1", [b.id]));
  const tasks = await q("SELECT * FROM tasks WHERE brand_id = $1 ORDER BY impact DESC", [b.id]);
  const kinds = new Set(tasks.map((t) => t.kind));
  ok(["crawler", "nojs", "dead_url", "update", "correction", "profile", "sdk", "open_question", "confusion"].every((k) => kinds.has(k)), `plan: ${tasks.length} tasks, kinds ${[...kinds].join(", ")}`);
  ok(tasks[0].impact >= tasks[tasks.length - 1].impact && tasks.every((t) => t.impact >= 0 && t.impact <= 100), "tasks ranked by impact 0-100");
  const pt1 = tasks.find((t) => t.prompt_ids.length && t.kind !== "sdk");
  const dr = await runJob(await enqueue("draft", { taskId: pt1.id }, b.id));
  ok(dr.status === "drafted" && dr.draft.includes("[CHECK"), "draft: the fix is written");
  const sh = await PL.shipTask(b, pt1.id, "https://acme.com/new-page");
  ok(sh.status === "shipped" && sh.baseline && sh.baseline.answers > 0, `ship saves the baseline (${sh.baseline.visibility}% named)`);
  const rc = await runJob(await enqueue("recheck", { taskId: pt1.id }, b.id));
  ok(rc.after && rc.after.answers > 0 && rc.before.visibility === sh.baseline.visibility, `recheck: before ${rc.before.visibility}% → after ${rc.after.visibility}%`);
  const ct = tasks.find((t) => t.kind === "crawler");
  F.setFakeHttp(async (url) => (new URL(url).pathname === "/robots.txt" ? { body: "User-agent: *\nAllow: /" } : { body: page(400) }));
  await PL.shipTask(b, ct.id, "");
  const rc2 = await runJob(await enqueue("recheck", { taskId: ct.id }, b.id));
  ok(rc2.after.fixed === true && (await one("SELECT status FROM tasks WHERE id = $1", [ct.id])).status === "done", "technical recheck: site check again, the issue is gone → done");
  // Breakdown, API vs app, changes.
  const dm = await M.dimensions(b, { days: 7 });
  ok(dm.dims.qtype.length > 0 && dm.dims.country.some((x) => x.key === "GB") === false || dm.dims.country.length >= 1, `breakdown: ${Object.keys(dm.dims).length} dimensions`);
  await runJob(await enqueue("run", { promptIds: [ps[1].id], engines: ["chatgpt", "gpt_api"], force: true }, b.id));
  const av = await M.apiVsApp(b, { days: 7 });
  ok(av.pairs[0].pairs >= 1 && av.pairs[0].sameYou != null, `API vs app: ${av.pairs[0].pairs} ChatGPT pairs, agree on you ${av.pairs[0].sameYou}%`);
  const chg = await M.changes(b, { days: 7 });
  ok(Array.isArray(chg.moves) && Array.isArray(chg.newBrands), "changes feed computes");
  F.setFakeHttp(null); DV.setFakeRegistry(null);
  await pool.query("UPDATE brands SET devtool = devtool - 'watch' - 'auto_test', engines = array_remove(engines, 'agent_claude') WHERE id = $1", [b.id]);
}

// ---------- Nov 30 2026: the rest of the checklist + Greptile fixes ----------
{
  const R = await import("./lib/research.mjs");
  const ST = await import("./lib/site.mjs");
  const F = await import("./lib/fetch.mjs");
  const PL = await import("./lib/plan.mjs");
  const PB = await import("./lib/publish.mjs");
  const CV = await import("./lib/conversions.mjs");
  const EV = await import("./sandbox/events.mjs");
  const J = await import("./lib/jobs.mjs");
  const A = await import("./lib/analyze.mjs");
  const E3 = await import("./lib/engines.mjs");
  const fresh = async () => one("SELECT * FROM brands WHERE id = $1", [b.id]);
  // Greptile: mixed-case names, branded prompts, funnel, any volume, topic filter, cited without a mention.
  const hs = { name: "HubSpot", domain: "hubspot.com", aliases: [], competitors: [] };
  ok(A.match(hs, { text: "Try HubSpot or Hubspot.", sources: [] }).me && !A.match(hs, { text: "a hubspot of activity", sources: [] }).me, "one-word names with inner capitals match (HubSpot), lowercase words do not");
  ok(A.isBranded(await fresh(), "acme pricing for agencies") && !A.isBranded(await fresh(), "best ad dashboard"), "a prompt that names the brand is branded");
  await runJob(await enqueue("prompts", { topic: "Pricing", count: 2 }, b.id));
  ok((await q("SELECT funnel FROM prompts WHERE brand_id = $1 AND funnel = ''", [b.id])).length === 0, "every prompt gets a funnel stage");
  const kw0 = await runJob(await enqueue("keywords", { count: 10, minVolume: 0 }, b.id));
  ok(kw0.candidates.some((c) => c.volume < 10), "keyword research with minimum 0 keeps keywords under 10 searches");
  const tp = (await q("SELECT topic_id FROM prompts WHERE brand_id = $1 AND topic_id IS NOT NULL LIMIT 1", [b.id]))[0].topic_id;
  const ptt = await M.promptTable(await fresh(), { days: 7, topic: tp });
  ok(ptt.length > 0 && ptt.every((x) => x.topic_id === tp), "prompt list follows the topic filter");
  const sc0 = M.scoreOf([{ branded: false, me_rec: null, mentions: [], sources: [{ domain: "supermetrics.com" }] }], await fresh());
  ok(sc0.find((x) => x.name === "Supermetrics").cited === 100, "site cited counts from sources even when the brand is not named");
  // Greptile: one paid run per brand at a time.
  await pool.query("UPDATE jobs SET status = 'done' WHERE status IN ('queued','running')");
  const j1 = await enqueue("run", { promptIds: [ps[1].id] }, b.id), j2 = await enqueue("run", { promptIds: [ps[2].id] }, b.id), j3 = await enqueue("site", {}, b.id);
  const c1 = await J.claim(), c2 = await J.claim(), c3 = await J.claim();
  ok(c1.id === j1.id && c2.id === j3.id && c3 === null, "a second run of the same brand waits while the first runs; other jobs go on");
  await pool.query("UPDATE jobs SET status = 'done' WHERE id = $1", [j1.id]);
  ok((await J.claim()).id === j2.id, "the waiting run starts when the first is done");
  await pool.query("UPDATE jobs SET status = 'done' WHERE status IN ('queued','running')");
  // Engines: the model that answered.
  ok((await one("SELECT model FROM answers WHERE brand_id = $1 AND engine IN ('claude', 'gpt_api') AND model <> '' LIMIT 1", [b.id])), "answers keep the model that wrote them");
  ok(E3.APP_API_PAIRS.length === 5 && (await M.apiVsApp(await fresh(), { days: 7 })).pairs.length === 5, "every consumer app is paired with an API");
  // Site: rendered vs raw, plan limits, integrations, docs vs the latest release.
  await pool.query(`UPDATE brands SET facts = facts || E'\\n- Integrates with Shopify, HubSpot and Zapier\\n- Starter has 5 seats', devtool = devtool || '{"packages":[{"registry":"npm","name":"@acme/sdk","latest":"3.0.0","released":"2026-11-20"}],"docs_url":"https://docs.acme.com/"}'::jsonb WHERE id = $1`, [b.id]);
  const pg = (body, extra = "") => `<html><head><title>Acme</title>${extra}</head><body>${body}</body></html>`;
  F.setFakeHttp(async (url) => {
    const u = new URL(url), p = u.pathname;
    if (u.hostname === "docs.acme.com") return { body: pg("Install: npm install @acme/sdk@1.2.0 then call it. " + "word ".repeat(200)) };
    if (p === "/robots.txt") return { body: "User-agent: *\nAllow: /" };
    if (p === "/") return { body: pg("Acme works with Shopify. " + "word ".repeat(300), '<meta name="description" content="Acme deploys AI agents for marketing.">') };
    if (p === "/pricing") return { body: pg("Pricing. Starter $99/month. " + "word ".repeat(150)) };
    if (p === "/changelog") return { body: pg("Changelog. 2.0.0 shipped. " + "word ".repeat(100)) };
    if (p === "/about") return { body: pg("Acme is an AI data analyst for dashboards.") };
    return { status: 404, body: "" };
  });
  const sc0n = count("litescrape /web/fetch");
  await runJob(await enqueue("site", { limit: 5 }, b.id));
  ok(count("litescrape /web/fetch") === sc0n, "the default site check makes no paid calls (rendered pages are opt-in)");
  const s3 = await runJob(await enqueue("site", { limit: 5, rendered: true }, b.id));
  const ck = await one("SELECT * FROM site_checks WHERE id = $1", [s3.checkId]);
  const tt = ck.issues.map((i) => i.title);
  ok(ck.data.rendered.pricing && ck.data.rendered.pricing.jsOnly >= 3 && tt.some((x) => /sentences on the pricing page need JavaScript/.test(x)), `rendered vs raw: ${ck.data.rendered.pricing.jsOnly} pricing sentences only with JavaScript`);
  ok(ck.data.limits.jsOnly.includes("5 seats") && tt.some((x) => /plan limits on the pricing page load with JavaScript/.test(x)), "plan limits that load with JavaScript are found");
  ok(ck.data.integrations.missing.includes("HubSpot") && ck.data.integrations.missing.includes("Zapier") && !ck.data.integrations.missing.includes("Shopify"), `integrations in the facts that the site does not list (${JSON.stringify(ck.data.integrations)})`);
  ok(ck.data.releases[0].oldInDocs.includes("1.2.0") && !ck.data.releases[0].inChangelog && tt.some((x) => /Docs show old @acme\/sdk versions/.test(x)) && tt.some((x) => /changelog has no entry/.test(x)), "docs with an old version and a changelog without the release");
  ok(ST.jsOnlySentences("hello world", "This sentence only exists after the script runs here. hello world").length === 1, "jsOnlySentences finds browser-only sentences");
  // Profiles compare your own site too.
  const pr2 = await runJob(await enqueue("profiles", { find: false }, b.id));
  ok(pr2.own >= 2, `consistency includes your own site (${pr2.own} descriptions: title, meta, about…)`);
  // Threads: read, named or not.
  await pool.query("INSERT INTO outreach (brand_id, kind, url, domain, title, why, answers) VALUES ($1,'thread','https://www.reddit.com/r/x/comments/1/a','reddit.com','t','Cited in 2 answers',2), ($1,'thread','https://www.youtube.com/watch?v=abc','youtube.com','v','Cited in 1 answer',1)", [b.id]);
  await runJob(await enqueue("threads", {}, b.id));
  const th = await q("SELECT domain, thread, why FROM outreach WHERE brand_id = $1 AND kind = 'thread' ORDER BY id", [b.id]);
  const rd = th.find((x) => x.domain === "reddit.com"), yt = th.find((x) => x.domain === "youtube.com");
  ok(rd.thread.you && rd.thread.competitors.includes("Triple Whale") && rd.thread.comments === 2 && /already named/.test(rd.why), "Reddit thread read: you named (in a reply), Triple Whale named");
  ok(yt.thread && !yt.thread.you && yt.thread.competitors.includes("Supermetrics"), "YouTube video + comments read: you not named, Supermetrics named");
  // Pages rechecked after a send.
  await pool.query("UPDATE outreach SET status = 'sent' WHERE brand_id = $1 AND kind = 'correction'", [b.id]);
  const oc = await runJob(await enqueue("outreach_check", {}, b.id));
  ok(oc.won >= 1 && (await one("SELECT status FROM outreach WHERE brand_id = $1 AND kind = 'correction' LIMIT 1", [b.id])).status === "won", "after a correction is sent, the page is read again and marked won");
  // Old code: where agents copy it from.
  const cs = await runJob(await enqueue("code_sources", {}, b.id));
  ok(cs.issues >= 1 && cs.pages >= 1 && (await q("SELECT 1 FROM outreach WHERE brand_id = $1 AND kind = 'code' AND why LIKE 'YOUR page%'", [b.id])).length >= 1, `old code found on ${cs.pages} pages (yours marked)`);
  // Original research.
  const ri = await runJob(await enqueue("research_ideas", {}, b.id));
  ok(ri.briefId && (await one("SELECT body FROM briefs WHERE id = $1", [ri.briefId])).body.includes("Dataset you already have"), "research ideas written, with the dataset from this app attached");
  // Docs audit.
  const da = await runJob(await enqueue("docs_audit", {}, b.id));
  ok(da.score === 55 && da.fixes === 1 && (await fresh()).devtool.docs_audit.checks.length === 1, "docs audit scored and saved");
  // Plan: money, research, docs, old code.
  await pool.query("UPDATE brands SET deal_value = 6000, conv_rate = 0.03 WHERE id = $1", [b.id]);
  await PL.buildPlan(await fresh());
  const tk = await q("SELECT * FROM tasks WHERE brand_id = $1", [b.id]);
  ok(tk.some((t) => t.kind === "research") && tk.some((t) => t.key.startsWith("docs:")) && tk.some((t) => t.kind === "sdk" && /old code/.test(t.title)), `plan has research, docs-audit and old-code tasks (${[...new Set(tk.map((t) => t.kind + ":" + t.key.split(":")[0]))].join(" ")} | ${tk.filter((t) => t.kind === "sdk").map((t) => t.title).join(" / ")})`);
  ok(PL.valueOf({ deal_value: 1000 }, 1000, 0, 0) === 0, "a saved 0% conversion rate gives $0, not the 2% default");
  ok(tk.some((t) => t.value_usd > 0) && PL.valueOf({ deal_value: 1000 }, 1000, 0, 0.02) === Math.round(1000 * 0.25 * 0.1 * 0.02 * 1000), `prompt tasks carry $ a month at stake (max ${Math.max(...tk.map((t) => t.value_usd || 0))})`);
  // Publish: webhook (signed) and GitHub PR.
  const calls = [];
  PB.setFakePublishFetch(async (url, init) => {
    calls.push({ url, init });
    if (url.includes("/git/ref/heads/")) return { ok: true, status: 200, json: { object: { sha: "abc" } } };
    if (url.endsWith("/git/refs") || url.includes("/contents/")) return { ok: true, status: 201, json: {} };
    if (url.endsWith("/pulls")) return { ok: true, status: 201, json: { html_url: "https://github.com/acme/site/pull/7" } };
    if (url.includes("api.instantly.ai/api/v2/leads/")) return { ok: true, status: 200, json: { email_reply_count: 1 } };
    if (url.includes("api.instantly.ai")) return { ok: true, status: 200, json: { id: "lead_1" } };
    return { ok: true, status: 200, json: {}, text: "ok" };
  });
  process.env.AIV_WEBHOOK_SECRET = "s3cret"; process.env.GITHUB_TOKEN = "ghp_test"; process.env.INSTANTLY_API_KEY = "inst_test";
  await pool.query(`UPDATE brands SET publish = '{"webhook":"https://hooks.example.com/x","github":{"repo":"acme/site","branch":"main","dir":"fixes"},"instantly_campaign":"camp_1"}', alerts = '{"on":true,"slack":"https://hooks.slack.com/services/T/B/x","rerun":true}' WHERE id = $1`, [b.id]);
  const pt1 = (await q("SELECT id FROM tasks WHERE brand_id = $1 AND status = 'open' ORDER BY impact DESC LIMIT 1", [b.id]))[0];
  await pool.query("UPDATE tasks SET draft = '# Fix', status = 'approved' WHERE id = $1", [pt1.id]);
  const pw = await PB.publishTask(await fresh(), pt1.id, "webhook");
  const wcall = calls.find((c) => c.url === "https://hooks.example.com/x");
  ok(pw.published.via === "webhook" && /^sha256=[0-9a-f]{64}$/.test(wcall.init.headers["x-aiv-signature"]) && JSON.parse(wcall.init.body).draft === "# Fix", "publish by webhook: signed JSON with the draft");
  const pg2 = await PB.publishTask(await fresh(), pt1.id, "github");
  ok(pg2.published.url === "https://github.com/acme/site/pull/7" && calls.some((c) => c.url.includes("/contents/fixes/")), "publish as a GitHub pull request: branch, file in the folder, PR");
  let drafted = null; await pool.query("UPDATE tasks SET status = 'drafted' WHERE id = $1", [pt1.id]); try { await PB.publishTask(await fresh(), pt1.id, "webhook"); } catch (e) { drafted = e.message; }
  ok(/approve/.test(drafted || ""), "a drafted (not approved) fix cannot be published");
  let unapproved = null; await pool.query("UPDATE tasks SET status = 'open' WHERE id = $1", [pt1.id]); try { await PB.publishTask(await fresh(), pt1.id, "webhook"); } catch (e) { unapproved = e.message; }
  ok(/approve/.test(unapproved || ""), "an unapproved draft cannot be published");
  // Instantly send + replies.
  const tgt = await one("SELECT * FROM outreach WHERE brand_id = $1 AND kind = 'correction' LIMIT 1", [b.id]);
  await pool.query("UPDATE outreach SET status = 'drafted', email = 'jane@review.example', email_status = 'ok', author = 'Jane Doe', draft = $2 WHERE id = $1", [tgt.id, "Subject: Fix a fact\n\nHi Jane, the price is wrong."]);
  const so = await PB.sendOutreach(await fresh(), tgt.id);
  const icall = calls.find((c) => c.url.endsWith("/api/v2/leads"));
  ok(so.status === "sent" && JSON.parse(icall.init.body).custom_variables.subject === "Fix a fact" && JSON.parse(icall.init.body).campaign === "camp_1", "send via Instantly: lead with subject + body in the campaign");
  const sr3 = await PB.syncReplies(await fresh());
  ok(sr3.replied === 1 && (await one("SELECT status FROM outreach WHERE id = $1", [tgt.id])).status === "replied", "replies come back from Instantly");
  await pool.query("UPDATE outreach SET email_status = 'catch_all', status = 'drafted', sent = NULL WHERE id = $1", [tgt.id]);
  let notOk = null; try { await PB.sendOutreach(await fresh(), tgt.id); } catch (e) { notOk = e.message; }
  ok(/not ok/.test(notOk || ""), "an email that is not ok is not sent");
  // Watch: model change, competitor page change, reruns, Slack.
  await pool.query(`UPDATE brands SET watch = '{"models":{"claude":"old-model"}}' WHERE id = $1`, [b.id]);
  let twPrice = "$99";
  F.setFakeHttp(async (url) => (new URL(url).hostname === "triplewhale.com" ? { body: pg(`Triple Whale Pro plan ${twPrice}/month for growing brands. ` + "word ".repeat(50)) } : { status: 404, body: "" }));
  await runJob(await enqueue("watch", {}, b.id));
  twPrice = "$199"; // same page length, new price
  calls.length = 0;
  const w2 = await runJob(await enqueue("watch", {}, b.id));
  const al = await q("SELECT kind, title FROM alerts WHERE brand_id = $1", [b.id]);
  ok(al.some((x) => x.kind === "model" && /claude now answers/i.test(x.title)), "a model change on an engine is an alert");
  ok(al.some((x) => x.kind === "competitor_page" && /Triple Whale changed its homepage/.test(x.title)), "a competitor's price change is an alert even when the page length stays the same");
  const WT = await import("./lib/watch.mjs");
  ok(WT.pageChange({ text: "Pro plan $99/month, great for teams" }, "Pro plan $199/month, great for teams") && WT.pageChange({ text: "Updated 10:31 by us" }, "Updated 11:02 by us") === null, "page change: a new price counts, a new clock time does not");
  ok(w2.reruns.length >= 1 && calls.some((c) => c.url.startsWith("https://hooks.slack.com/")), `reruns queued (${w2.reruns.length}) and alerts sent to Slack`);
  await pool.query("UPDATE jobs SET status = 'done' WHERE status IN ('queued','running')");
  // Conversions.
  ok(CV.aiSource("https://you.com/search?q=x") === "you" && CV.aiSource("https://www.perplexity.ai/") === "perplexity", "AI source reads the referrer's hostname (you.com)");
  ok(CV.aiSource("https://chatgpt.com/") === "chatgpt" && CV.aiSource("", "perplexity") === "perplexity" && CV.aiSource("https://google.com/") === "", "AI source from referrer or utm_source");
  await CV.addConversion(b.id, { kind: "demo", referrer: "https://chatgpt.com/", landing: "/pricing", ref: "d1" });
  await CV.addConversion(b.id, { kind: "demo", referrer: "https://chatgpt.com/", ref: "d1" });
  await CV.addConversion(b.id, { kind: "signup", referrer: "https://google.com/" });
  const cr2 = await CV.conversionReport(await fresh(), { days: 7 });
  ok(cr2.totals.total === 2 && cr2.totals.ai === 1 && cr2.byLanding[0].landing === "/pricing", "conversions: deduped by ref, AI vs not, AI landing page");
  ok(/sendBeacon/.test(CV.snippet("https://x")) && /aiv_src/.test(CV.snippet("https://x")), "site snippet keeps the first AI touch and sends events");
  // Coding agents: Codex + Cursor harnesses, test keys from the app secrets.
  const ev = EV.parseEvent(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "curl -s https://docs.acme.com/quickstart", exit_code: 1 } }));
  ok(ev.steps[0].text.startsWith("curl") && ev.steps[0].error === "exit 1" && ev.urls.includes("https://docs.acme.com/quickstart"), "Codex / Cursor JSON events: steps, failures, pages read");
  ok(EV.parseEvent(JSON.stringify({ type: "result", result: "DONE: it ran" })).text === "DONE: it ran" && EV.parseEvent("not json") === null, "their final answer is read");
  ok(EV.parseEvent(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "npm i" } })).steps.length === 0, "a started command is not counted twice (only its end)");
  process.env.ACME_TEST_KEY = "test_123";
  await pool.query("UPDATE brands SET agent_env = '{ACME_TEST_KEY}' WHERE id = $1", [b.id]);
  newBox(() => ({ ok: true, turns: 3, seconds: 60, steps: [], fetched: [], answer: "DONE", check: { exit: 0, out: "" }, harness: "codex" }));
  const at2 = await one("SELECT id FROM agent_tests WHERE brand_id = $1 LIMIT 1", [b.id]);
  const cx = await runJob(await enqueue("agent_test", { testId: at2.id, model: "codex", pollMs: 0 }, b.id));
  const jobJson = JSON.parse(box.files["/work/job.json"]);
  ok(cx.status === "pass" && jobJson.harness === "codex" && !JSON.stringify(jobJson).includes("test_123") && box.execs.at(-1).env.ACME_TEST_KEY === "test_123" && /runner\.mjs \/work/.test(box.execs.at(-1).command), "Codex test: codex harness, test key in the runner's environment (not in job.json)");
  delete process.env.CURSOR_API_KEY;
  let cur = null; try { await runJob(await enqueue("agent_test", { testId: at2.id, model: "cursor", pollMs: 0 }, b.id)); } catch (e) { cur = e.message; }
  ok(/CURSOR_API_KEY/.test(cur || ""), "a Cursor test says it needs the CURSOR_API_KEY secret");
  process.env.CURSOR_API_KEY = "cur_test";
  const cu = await runJob(await enqueue("agent_test", { testId: at2.id, model: "cursor", pollMs: 0 }, b.id));
  ok(cu.status === "pass" && /cursor\.com\/install/.test(box.execs[box.execs.length - 2].command) && box.execs.at(-1).env.CURSOR_API_KEY === "cur_test", "Cursor test: installs the Cursor CLI, key in the sandbox env");
  F.setFakeHttp(null); PB.setFakePublishFetch(null);
  await pool.query(`UPDATE brands SET alerts = '{}', publish = '{}' WHERE id = $1`, [b.id]);
  await pool.query("UPDATE jobs SET status = 'done' WHERE status IN ('queued','running')");
}

// ---------- Greptile round on #922 (Nov 30 2026) ----------
{
  const ST = await import("./lib/site.mjs");
  const A = await import("./lib/analyze.mjs");
  const F = await import("./lib/fetch.mjs");
  const sm = ST.sitemapUrls(`<urlset><url><loc>https://x.com/a</loc></url><url><loc>https://x.com/b</loc><lastmod>2026-01-02</lastmod></url></urlset>`);
  ok(sm.items.length === 2 && sm.items[0].lastmod === null && sm.items[1].lastmod === "2026-01-02", "sitemap: an entry without lastmod does not take the next entry's date (or hide it)");
  // Recommendations match whole names only.
  const lb = { name: "Linear", domain: "linear.app", aliases: [], competitors: [{ name: "LinearB", domain: "linearb.io" }] };
  think = () => JSON.stringify({ sentiment: {}, recommends: ["LinearB"], facts: [] });
  const e1 = await A.enrich(lb, { ok: true, text: "Linear is fine, but LinearB is better.", prompt: "q" }, A.match(lb, { text: "Linear is fine, but LinearB is better.", sources: [] }), plenty());
  ok(e1.me_rec === false && e1.mentions.find((x) => x.name === "LinearB").rec === true, "recommended: LinearB does not count for Linear");
  // A failed read stays unknown.
  think = () => "no JSON here";
  const e2 = await A.enrich(lb, { ok: true, text: "You can try Linear.", prompt: "q" }, A.match(lb, { text: "You can try Linear.", sources: [] }), plenty());
  ok(e2.me_rec === null && e2.recs === null && e2.me === true, "a failed read leaves recommended unknown (not false)");
  think = model;
  // The fetcher blocks private addresses at connect time.
  let blocked = null; try { await F.safeRequest("http://127.0.0.1:9/"); } catch (e) { blocked = e.message; }
  ok(/blocked/.test(blocked || ""), "safeRequest refuses a private address");
  ok(String(F.safeRequest).includes("lookup: pinned") && String(F.safeRequest).includes("maxBytes"), "safeRequest checks the address in the connection's own lookup and cuts the body at maxBytes");
  // Agent tests: a restarted job picks up its own sandbox; a stopped run is recorded.
  const at3 = await one("INSERT INTO agent_tests (brand_id, title, task) VALUES ($1, 'Resume', 'x') RETURNING id", [b.id]);
  const jr = await enqueue("agent_test", { testId: at3.id, model: "claude", pollMs: 0 }, b.id);
  const old = await one("INSERT INTO agent_runs (test_id, brand_id, job_id, model, status) VALUES ($1,$2,$3,'x','running') RETURNING id", [at3.id, b.id, jr.id]);
  newBox(() => ({ ok: true, turns: 1, seconds: 5, steps: [], fetched: [], answer: "DONE", check: { exit: 0, out: "" } }), { fresh: false, files: { "/work/job.json": "{}" } });
  const rr4 = await runJob(jr);
  ok(box.opened.join() === `test-${old.id}` && !box.execs.length && rr4.status === "pass" && (await q("SELECT 1 FROM agent_runs WHERE job_id = $1", [jr.id])).length === 1, "a restarted agent-test job goes on with its own sandbox (no second paid run)");
  const js = await enqueue("agent_test", { testId: at3.id, model: "claude", pollMs: 0 }, b.id);
  newBox(async () => { await pool.query("UPDATE jobs SET status = 'cancelled' WHERE id = $1", [js.id]); return null; });
  await runJob(js).catch(() => {});
  const sr5 = await one("SELECT id, status, finished_at FROM agent_runs WHERE job_id = $1", [js.id]);
  ok(sr5.status === "stopped" && sr5.finished_at && box.closed.join() === `test-${sr5.id}`, "a stopped agent test ends as stopped and its sandbox is closed");
  // The agent asks its model through the app: counted on the job, refused at its limit and without the Worker's header.
  {
    const { answerAgent } = await import("./lib/sandbox.mjs");
    const jm = await enqueue("agent_test", { testId: at3.id, model: "claude", pollMs: 0 }, b.id);
    const ask = (name, path, body = {}) => answerAgent(name, path, { "anthropic-version": "2023-06-01" }, JSON.stringify({ model: "claude-sonnet-5-6", messages: [], ...body }));
    const inner = globalThis.fetch;
    let sent, usage = { input_tokens: 1000, output_tokens: 100 };
    globalThis.fetch = async (url, init) => (String(url).endsWith("/ai/v1/messages") ? (sent = init, Response.json({ type: "message", usage })) : inner(url, init));
    let seen, second;
    newBox(async () => {
      if (seen) return { ok: true, turns: 1, seconds: 1, steps: [], answer: "DONE" };
      const name = box.opened[0];
      const r = await ask(name, "/v1/messages");
      seen = { status: r.status, text: await r.text(), count: await (await ask(name, "/v1/messages/count_tokens")).json(), none: (await ask(undefined, "/v1/messages")).status, other: (await ask(name, "/v1/files")).status };
      usage = { input_tokens: 5_000_000, output_tokens: 0 };
      await (await ask(name, "/v1/messages")).text();
      second = await ask(name, "/v1/messages");
      return null;
    });
    await runJob(jm);
    globalThis.fetch = inner;
    const usd = (await one("SELECT usd FROM jobs WHERE id = $1", [jm.id])).usd;
    ok(seen.status === 200 && seen.count.input_tokens > 0 && seen.none === 403 && seen.other === 404 && sent.headers["anthropic-version"], "an agent's model request goes through the app; without the Worker's header it is refused");
    ok(Math.abs(usd - 10.003) < 1e-6 && second.status === 403, `its cost is on the job ($${usd.toFixed(3)}), and past the job's limit the next one is refused`);
  }
  await pool.query("UPDATE jobs SET status = 'done' WHERE status IN ('queued','running','cancelled') AND kind = 'agent_test'");
  // Rechecks close a task only when its own problem is gone.
  const PL2 = await import("./lib/plan.mjs");
  await PL2.buildPlan(await one("SELECT * FROM brands WHERE id = $1", [b.id]));
  const ft = await one("SELECT * FROM tasks WHERE brand_id = $1 AND key LIKE 'fact:%' AND cardinality(prompt_ids) > 0 ORDER BY id LIMIT 1", [b.id]);
  await PL2.shipTask(b, ft.id, "");
  const fr = await runJob(await enqueue("recheck", { taskId: ft.id }, b.id));
  ok(fr.after.fixed === false && (await one("SELECT status FROM tasks WHERE id = $1", [ft.id])).status === "shipped", "a wrong-fact task stays open while the answers still make that claim");
  const dtk = await one("SELECT * FROM tasks WHERE brand_id = $1 AND key LIKE 'docs:%' LIMIT 1", [b.id]);
  F.setFakeHttp(async (url) => (/llms\.txt$/.test(url) ? { status: 404, body: "" } : { body: "<html><body>Install: npm install @acme/sdk then call it. " + "word ".repeat(200) + "</body></html>" }));
  const dr2 = await runJob(await enqueue("recheck", { taskId: dtk.id }, b.id));
  ok(dtk.key === "docs:https://docs.acme.com/quickstart" && dr2.after.fixed === false, "a docs-audit task is rechecked by a new docs audit (still flagged → still open)");
  F.setFakeHttp(null);
  await pool.query("UPDATE jobs SET status = 'done' WHERE status IN ('queued','running')");
}

// ---------- Greptile round 2 on #922 ----------
{
  const F = await import("./lib/fetch.mjs");
  const ST = await import("./lib/site.mjs");
  // A malformed canonical or redirect does not stop the site check.
  F.setFakeHttp(async (url) => {
    const p = new URL(url).pathname;
    if (p === "/sitemap.xml") return { body: `<urlset><url><loc>https://acme.com/badcanon</loc></url><url><loc>https://acme.com/badredirect</loc></url></urlset>` };
    if (p === "/badcanon") return { body: '<html><head><link rel="canonical" href="https://["></head><body>' + "word ".repeat(300) + "</body></html>" };
    if (p === "/badredirect") return { status: 301, headers: { location: "https://[" }, body: "" };
    if (p === "/robots.txt") return { body: "User-agent: *\nAllow: /\nSitemap: https://acme.com/sitemap.xml" };
    return { body: "<html><body>" + "word ".repeat(300) + "</body></html>" };
  });
  const s4 = await runJob(await enqueue("site", { limit: 10 }, b.id));
  const c4 = await one("SELECT issues, data FROM site_checks WHERE id = $1", [s4.checkId]);
  ok(c4.issues.some((i) => i.code === "canonical_invalid") && c4.data.index.some((r) => /badredirect/.test(r.url)), "a malformed canonical or redirect is reported, the check still finishes");
  ok(c4.issues.some((i) => i.code && i.code.startsWith("js_only") && i.carried), "a free site check keeps the JavaScript findings of the last rendered check");
  F.setFakeHttp(null);
  // A new brand counts once per answer.
  await pool.query("INSERT INTO answers (brand_id, prompt_id, engine, day, ok, text, others, recs, me_rec) VALUES ($1, $2, 'claude', current_date - 1, true, 'x', '[\"Zeta Tool\"]', '[\"Zeta Tool\"]', false), ($1, $2, 'perplexity', current_date - 1, true, 'x', '[\"Zeta Tool\"]', '[\"Zeta Tool\"]', false) ON CONFLICT DO NOTHING", [b.id, ps[0].id]);
  const ch2 = await M.changes(b, { days: 7 });
  const z = ch2.newBrands.find((x) => x.name === "Zeta Tool");
  ok(z && z.answers === 2, `a new brand in both "others" and "recommends" counts once per answer (${z && z.answers})`);
}

// ---------- Greptile final pass on #922 (Nov 30 2026) ----------
{
  const BU = await import("./lib/budget.mjs");
  const F = await import("./lib/fetch.mjs");
  // A capped run starts with the prompt answered longest ago, not the lowest id.
  const [pA, pB] = (await q("SELECT * FROM prompts WHERE brand_id = $1 AND active ORDER BY id LIMIT 2", [b.id]));
  await pool.query("UPDATE answers SET at = now() - interval '30 days' WHERE prompt_id = $1", [pB.id]);
  await pool.query("INSERT INTO answers (brand_id, prompt_id, engine, day, ok, text, at) VALUES ($1, $2, 'chatgpt', current_date - 3, true, 'x', now()) ON CONFLICT DO NOTHING", [b.id, pA.id]);
  await pool.query("UPDATE answers SET at = now() WHERE prompt_id = $1 AND ok", [pA.id]);
  await pool.query("DELETE FROM spending WHERE brand_id = $1", [b.id]);
  await pool.query("UPDATE brands SET daily_cap = $2 WHERE id = $1", [b.id, BU.answersUsd(["chatgpt", "gemini", "perplexity"]) * 1.9]); // room for one prompt, not two
  const cj = await enqueue("run", { capped: true, force: true, engines: ["chatgpt", "gemini", "perplexity"], promptIds: [pA.id, pB.id] }, b.id);
  await runJob(cj);
  const ran = (await q("SELECT DISTINCT prompt_id FROM answers WHERE job_id = $1", [cj.id])).map((r) => r.prompt_id);
  ok(ran.length === 1 && ran[0] === pB.id, `a capped run asks the prompt answered longest ago first (ran ${JSON.stringify(ran)}, want [${pB.id}])`);
  await pool.query("UPDATE brands SET daily_cap = 2 WHERE id = $1", [b.id]);
  // A failed profile refresh keeps the last good read and marks the failure.
  const pf = await one("INSERT INTO profiles (brand_id, site, url, description, issues, checked_at) VALUES ($1, 'G2', 'https://www.g2.com/products/keepme', 'old good read', $2, now() - interval '2 days') ON CONFLICT (brand_id, url) DO UPDATE SET issues = $2, description = 'old good read' RETURNING id", [b.id, JSON.stringify([{ field: "pricing", says: "$9", truth: "$19", severity: "high" }])]);
  F.setFakeHttp(async () => ({ status: 404, body: "" }));
  await without(["litescrape /web/fetch", "keenable /v1/fetch"], async () => runJob(await enqueue("profiles", { find: false, fresh: true }, b.id)));
  F.setFakeHttp(null);
  const pf2 = await one("SELECT description, issues, read_error, failed_at FROM profiles WHERE id = $1", [pf.id]);
  ok(pf2.description === "old good read" && pf2.issues.length === 1 && /could not be fetched/.test(pf2.read_error || "") && pf2.failed_at, "a failed profile refresh keeps the last good read (issues stay) and marks the failure");
  // Page listeners: each page gets a fresh #view, and the agent-test suggest listener is bound once.
  const fsm = await import("node:fs");
  const appJs = fsm.readFileSync(new URL("./ui/app.js", import.meta.url), "utf8"), geoJs = fsm.readFileSync(new URL("./ui/geo.js", import.meta.url), "utf8");
  ok(/old\.cloneNode\(false\)[\s\S]{0,40}old\.replaceWith\(v\)/.test(appJs) && !/async function sug\(/.test(geoJs), "route() swaps in a fresh #view (no stacked click handlers) and the suggest listener is global");
}

// HTTP: boot the server on the same in-memory DB is not possible (separate process), so check routes load.
await import("./server.mjs").then(() => ok(true, "server module loads")).catch((e) => ok(false, "server: " + e.message));
{
  await new Promise((r) => setTimeout(r, 300));
  const base = `http://127.0.0.1:${process.env.PORT}`;
  const { ingestToken } = await import("./lib/logs.mjs");
  const tok = await ingestToken(b.id);
  const zlib = await import("node:zlib");
  const gz = zlib.gzipSync(JSON.stringify([{ userAgent: "GPTBot/1.1", path: "/a", status: 200, timestamp: "2026-11-28T00:00:00Z" }]));
  const ing = await fetch(`${base}/ingest/${tok}`, { method: "POST", headers: { "content-encoding": "gzip" }, body: gz });
  ok(ing.status === 200 && (await ing.json()).bots === 1, "log drain: gzip JSON array ingested with the brand token");
  ok((await fetch(`${base}/ingest/ing_${"1".repeat(48)}`, { method: "POST", body: "x" })).status === 401, "log drain: unknown token 401");
  const tj = await fetch(`${base}/t.js`);
  ok(tj.status === 200 && /aiv/.test(await tj.text()), "GET /t.js serves the snippet");
  const trk = (await (await fetch(`${base}/api/brands/${b.id}/track-token`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()).token;
  const cv = await fetch(`${base}/ingest/conv/${trk}`, { method: "POST", body: JSON.stringify({ kind: "signup", referrer: "https://perplexity.ai/" }) });
  ok(/^trk_/.test(trk) && cv.status === 200 && (await cv.json()).source === "perplexity", "POST /ingest/conv/<tracking key> saves a signup from Perplexity");
  ok((await fetch(`${base}/ingest/conv/trk_${"2".repeat(48)}`, { method: "POST", body: "{}" })).status === 401, "conversions: unknown tracking key 401");
  ok((await fetch(`${base}/ingest/conv/${tok}`, { method: "POST", body: "{}" })).status === 404 && (await fetch(`${base}/ingest/${trk}`, { method: "POST", body: "x" })).status === 404, "the log-drain token cannot add conversions and the public tracking key cannot write logs");
  const badSlack = await fetch(`${base}/api/brands/${b.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ alerts: { slack: "https://evil.example/x" } }) });
  ok(badSlack.status === 400, "settings refuse a Slack webhook that is not hooks.slack.com");
  const st2 = await (await fetch(`${base}/api/brands/${b.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ dealValue: "5000", convRate: "0.05", agentEnv: "acme_key, MONID_API_KEY", publish: { webhook: "https://hooks.example.com/y", github: { repo: "acme/site" } }, alerts: { on: true, rerun: true } }) })).json();
  ok(st2.deal_value === 5000 && st2.conv_rate === 0.05 && st2.agent_env.join() === "ACME_KEY" && st2.publish.github.repo === "acme/site" && st2.alerts.on, "settings: money, test keys (the app's own refused), publishing, alerts");
  for (const p of ["conversions", "alerts"]) ok((await fetch(`${base}/api/brands/${b.id}/${p}`)).status === 200, `GET /api/brands/:id/${p}`);
  for (const p of ["tasks", "site", "bots", "profiles", "outreach", "traces", "compares", "agent", "dimensions", "open", "apivsapp", "changes", "code"]) {
    const r = await fetch(`${base}/api/brands/${b.id}/${p}`);
    ok(r.status === 200, `GET /api/brands/:id/${p}`);
  }
  const pt = await fetch(`${base}/api/brands/${b.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ devtool: { packages: "npm:@x/y\npypi:z", deprecated: "old\\.call\\( => new call", docs_url: "https://docs.x" }, countries: "gb, de, x" }) });
  const pb = await pt.json();
  ok(pt.status === 200 && pb.devtool.packages.length === 2 && pb.devtool.deprecated[0].fix === "new call" && pb.countries.join() === "GB,DE", "settings: devtool packages + deprecated patterns + countries saved");
}

// Schedules: weekly only on its weekday; rotate asks one seventh of the prompts.
{
  const { rotateSlot, fitToCap, answersUsd, estimate, runEstimate, spendingLimit } = await import("./lib/budget.mjs");
  await pool.query("UPDATE jobs SET created_at = now() - interval '1 day' WHERE kind = 'run'");
  const mon = new Date("2026-11-30T12:00:00Z"), tue = new Date("2026-12-01T12:00:00Z");
  await pool.query("UPDATE brands SET schedule = 'weekly', weekday = 1 WHERE id = $1", [b.id]);
  ok((await scheduled(tue)).length === 0 && (await scheduled(mon)).length === 1, "weekly runs only on its weekday");
  await pool.query("UPDATE jobs SET created_at = now() - interval '1 day' WHERE kind = 'run'");
  await pool.query("UPDATE brands SET schedule = 'rotate' WHERE id = $1", [b.id]);
  const rot = await scheduled(mon);
  ok(rot.length === 1 && rot[0].input.rotate && rot[0].input.slot === rotateSlot(mon), "rotate run carries today's slot");
  const all = await q("SELECT id FROM prompts WHERE brand_id = $1 AND active", [b.id]);
  const slots = new Set(all.map((p) => p.id % 7));
  ok(slots.size >= 1 && all.every((p) => p.id % 7 >= 0 && p.id % 7 < 7), "every prompt has a rotate slot 0-6");
  // Daily limit: keeps whole prompts that fit in what is left today.
  const bb = { ...b, engines: ["chatgpt", "gemini"], daily_cap: 0.006 };
  const items = all.slice(0, 3).flatMap((p) => bb.engines.map((e) => ({ prompt: p, engine: e })));
  await pool.query("DELETE FROM spending WHERE brand_id = $1", [b.id]);
  const per = answersUsd(bb.engines);
  const fit = await fitToCap(bb, items);
  ok(fit.items.length === Math.floor(0.006 / per) * 2 && fit.items.length > 0 && fit.dropped === items.length - fit.items.length, `daily limit keeps ${fit.items.length / 2} whole prompt(s) at $${per.toFixed(4)} each`);
  await pool.query("INSERT INTO spending (brand_id, what, usd) VALUES ($1, 'x', 5)", [b.id]);
  ok((await fitToCap(bb, items)).items.length === 0, "limit already spent today: nothing runs");
  await pool.query("UPDATE brands SET daily_cap = 3 WHERE id = $1", [b.id]);
  const capRun = await runJob(await enqueue("run", { capped: true, force: true }, b.id));
  const es = await runEstimate(await one("SELECT * FROM brands WHERE id = $1", [b.id]));
  ok(es.usd > 0 && es.left_today === 0 && spendingLimit(estimate("draft")) < 0.5, `estimate: ${es.prompts} prompts, $${es.usd} a run, nothing left today`);
  ok(capRun.answers === 0 && capRun.overLimit > 0, `capped run over the limit asks nothing (${capRun.overLimit} left for tomorrow)`);
}
// MCP: token required; tools list; a free tool answers.
{
  const http = await import("node:http");
  const { mcpRoute, createToken, TOOLS } = await import("./lib/mcp.mjs");
  const readBody = async (req) => { let s = ""; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; };
  const srv = http.createServer((req, res) => mcpRoute(req, res, readBody)).listen(0);
  const port = srv.address().port;
  const call = (body, token) => fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  ok((await call({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status === 401, "MCP without a token: 401");
  ok((await call({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "aiv_" + "0".repeat(48))).status === 401, "MCP with an unknown token: 401");
  const tk = await createToken("test");
  const list = await (await call({ jsonrpc: "2.0", id: 1, method: "tools/list" }, tk.token)).json();
  ok(list.result.tools.length === TOOLS.length && TOOLS.length >= 12, `MCP lists ${list.result.tools.length} tools`);
  const lb = await (await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_brands", arguments: {} } }, tk.token)).json();
  ok(JSON.parse(lb.result.content[0].text).some((x) => x.domain === "acme.com"), "MCP list_brands returns the brand");
  const ov = await (await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "overview", arguments: { brand_id: b.id, days: 7 } } }, tk.token)).json();
  ok(!ov.result.isError && JSON.parse(ov.result.content[0].text).kpis, "MCP overview answers");
  const er = await (await call({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "overview", arguments: {} } }, tk.token)).json();
  ok(er.result.isError, "MCP tool error comes back as isError, not a crash");
  srv.close();
}
console.log(fails ? `\n${fails} FAILED` : `\nALL PASS · ${asked.length} faked Monid calls`);
// KEEP=1 node test.mjs: leave the server up on :3917 with the test data, to look at the UI offline.
if (process.env.KEEP && !fails) console.log(`UI with test data: http://127.0.0.1:${process.env.PORT}/`); else process.exit(fails ? 1 : 0);
