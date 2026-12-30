// Offline test: in-memory Postgres; Monid, AI Gateway and Google faked from fixtures/. Costs nothing.
//   node test.mjs
// Never touch a configured database: lib/db.mjs prefers DATABASE_URL over PGLite.
delete process.env.DATABASE_URL;
delete process.env.GOOGLE_CREDENTIALS;
process.env.PGLITE_DIR = "memory";
process.env.CLOUDFLARE_ACCOUNT_ID = "test";
const { readFileSync } = await import("node:fs");
const { forgetHealth, timing } = await import("@app/client");
const { migrate, one, q, pool } = await import("./lib/db.mjs");
const { enqueue, runJob } = await import("./lib/jobs.mjs");
const { analyze } = await import("./lib/ai.mjs");
timing.second = 0;

const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url), "utf8"));
const LABS = (n) => `dataforseo /labs/${n}`, LINKS = (n) => `dataforseo /backlinks/${n}`;
const answer = { result: { text: "Semrush and Ahrefs are popular. Acme is also good.", sources: [{ url: "https://zapier.com/blog/x", label: "Zapier" }] } };
const ANSWERS = {
  [LABS("keyword-overview")]: "keyword_overview", [LABS("keyword-ideas")]: "keyword_ideas", [LABS("related-keywords")]: "related_keywords", [LABS("keyword-suggestions")]: "keyword_suggestions",
  [LABS("domain-rank-overview")]: "domain_rank_overview", [LABS("competitors-domain")]: "competitors_domain", [LABS("relevant-pages")]: "relevant_pages", [LABS("serp-competitors")]: "serp_competitors",
  // Make each domain's ranked keywords differ so the gap has candidates.
  [LABS("ranked-keywords")]: (i) => { const r = fx("ranked_keywords"); if (i.target !== "acme.com") for (const it of r[0].items) { it.keyword_data.keyword += ` tool ${i.target.length}`; it.ranked_serp_element.serp_item.rank_group = 4; } return r; },
  [LINKS("summary")]: "backlinks_summary", [LINKS("backlinks")]: "bl_backlinks", [LINKS("referring-domains")]: "bl_referring_domains", [LINKS("anchors")]: "bl_anchors", [LINKS("domain-pages-summary")]: "bl_pages",
  [LINKS("history")]: "bl_history", [LINKS("timeseries-new-lost")]: "bl_new_lost", [LINKS("domain-intersection")]: "bl_intersection",
  // One bulk call returns a count for every URL it was sent.
  [LINKS("bulk-referring-domains")]: (i) => [{ items: i.targets.map((t, k) => ({ target: t, referring_domains: 3 + k * 4, referring_domains_nofollow: 1, referring_main_domains: 3 + k * 3 })) }],
  "dataforseo /domain/domain-technologies": "technologies", "dataforseo /onpage/lighthouse": "lighthouse",
  "dataforseo /ai/mentions-search": "llm_search", "dataforseo /ai/mentions-target-metrics": "llm_agg", "dataforseo /ai/mentions-top-pages": "llm_top_pages",
  "litescrape /google/search": "google_search", "litescrape /google/ai-overview": "google_ai_overview", "litescrape /google/autocomplete": "google_autocomplete", "litescrape /google/maps": "google_maps",
  "litescrape /web/fetch": () => ({ url: "https://acme.com/", title: "Acme", content: "We sell AI agents for marketing teams." }),
  "crawl4ai /web/serp": () => ({ rows: [{ position: 1, title: "Else", url: "https://else.com/" }] }), "serpapi /google/search": "google_search",
  "anyapi /chatgpt.search": () => ({ data: { answer: answer.result.text, citations: [{ url: "https://zapier.com/blog/x", title: "Zapier" }] } }),
  "anyapi /perplexity.search": () => ({ data: { answer: answer.result.text, citations: answer.result.sources } }), "cloro /gemini/ask": () => answer,
  "dataforseo /ai/claude-response": () => [{ items: [{ type: "message", sections: [{ text: answer.result.text, annotations: [{ url: "https://zapier.com/blog/x" }] }] }] }],
};
const model = (m) => {
  if (/score 0-3/.test(m)) return JSON.stringify({ s: Array(200).fill(3) });
  if (/Write 15 questions/.test(m)) return JSON.stringify({ prompts: ["best seo tool for agencies", "ahrefs alternative cheap"] });
  if (/real business competitors/.test(m)) return JSON.stringify({ competitors: [] });
  if (/2 plain sentences/.test(m)) return "Acme sells AI marketing agents. For founder-led companies.";
  throw new Error(`unexpected prompt ${m.slice(0, 80)}`);
};
const PRICE = 0.001;
let asked = [];             // "provider endpoint" of every Monid call
let override = {};          // the same key → (input) => answer, for one test
const down = new Set();     // keys that fail
const google = {};          // url part → (body) => answer
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (/^http:\/\/(127\.|localhost)/.test(u)) return realFetch(url, init);
  const g = Object.keys(google).find((k) => u.includes(k));
  if (g) return Response.json(google[g](init?.body && !(init.body instanceof URLSearchParams) ? JSON.parse(init.body) : null, u));
  const body = JSON.parse(init.body);
  if (u.includes("chat/completions")) return Response.json({ choices: [{ message: { content: model(body.messages.at(-1).content) }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 200 } });
  const id = `${body.provider} ${body.endpoint}`;
  asked.push(id);
  const run = { runId: `r${asked.length}`, providerResponse: { httpStatus: 200 } };
  if (down.has(id)) return Response.json({ ...run, status: "FAILED", reason: "down", cost: { value: 0 } });
  const input = { ...body.input?.query, ...body.input?.body }, a = override[id] || ANSWERS[id];
  if (!a) return Response.json({ ...run, status: "FAILED", reason: `no fixture for ${id}`, cost: { value: 0 } });
  return Response.json({ ...run, status: "COMPLETED", output: typeof a === "string" ? fx(a) : await a(input), cost: { value: PRICE } });
};
/** Run `fn` with these endpoints down. */
const without = async (ids, fn) => { ids.forEach((x) => down.add(x)); forgetHealth(); try { return await fn(); } finally { down.clear(); forgetHealth(); } };

let fails = 0;
const check = async (name, fn) => { try { const note = await fn(); console.log(`ok   ${name}${note ? `  ${note}` : ""}`); } catch (e) { fails++; console.log(`FAIL ${name}: ${e.stack || e.message}`); } };
const run = async (kind, input, pid = null) => { const j = await enqueue(kind, input, pid); return runJob(j); };

await migrate();
const p = await one(`INSERT INTO projects (name, domain, competitors) VALUES ('Acme', 'acme.com', '{semrush.com,ahrefs.com}') RETURNING *`);

await check("setup", async () => { const r = await run("setup", {}, p.id); return `about: ${r.about.slice(0, 40)}…`; });
await check("domain", async () => { const r = await run("domain", { domain: "https://www.acme.com/", limit: 1000 }); if (!r.keywords.length || !r.pages.length) throw new Error("empty"); return `${r.keywords.length} kw, ${r.pages.length} pages, ${r.competitors.length} competitors, rank ${r.backlinks.rank}`; });
await check("keywords", async () => { const r = await run("keywords", { seed: "seo tool", limit: 5 }); if (!r.seedRow) throw new Error("no seed row"); return `${r.keywords.length} keywords, seed volume ${r.seedRow.volume}`; });
await check("serp", async () => { const r = await run("serp", { keyword: "best seo tool", domain: "acme.com" }); if (!r.barrier || r.barrier.median == null) throw new Error("no barrier"); return `${r.organic.length} organic, aio ${r.aio.present} (${r.aio.refs.length} refs), ${r.barrier.verdict}`; });
await check("gap", async () => { const r = await run("gap", { domain: "acme.com", competitors: ["semrush.com", "ahrefs.com"], minVolume: 0, barrierTop: 2 }, p.id); if (!r.rows.length) throw new Error("no candidates"); return `${r.candidates} candidates, top: ${r.rows[0].keyword} (${r.rows[0].score})`; });
await check("backlinks", async () => { const r = await run("backlinks", { domain: "acme.com", competitors: ["semrush.com"] }, p.id); return `${r.domains.length} domains`; });
await check("rank", async () => {
  await pool.query("INSERT INTO tracked (project_id, keyword) VALUES ($1, 'best seo tool')", [p.id]);
  await run("rank", {}, p.id);
  const r = await one("SELECT * FROM ranks LIMIT 1");
  return `position ${r.position}, ${r.top.length} results stored`;
});
await check("ai", async () => {
  await pool.query("INSERT INTO prompts (project_id, prompt) VALUES ($1, 'best seo tool')", [p.id]);
  const r = await run("ai", { runs: 1, engines: ["chatgpt", "aio"] }, p.id);
  return `rate ${r.rate}%, sov ${r.shareOfVoice.map((x) => x.domain).join(",")}`;
});
await check("analyze", async () => {
  const a = analyze({ domain: "acme.com", competitors: ["semrush.com"], brand_terms: [] }, "Try Semrush first, then Acme.", []);
  if (!a.mentioned || a.position !== 2) throw new Error(JSON.stringify(a));
});
await check("link barrier = 1 bulk call", async () => { const r = await run("serp", { keyword: "bulk barrier test" }); if (r.barrier.min !== 3 || r.barrier.pages[1].rd !== 7) throw new Error(JSON.stringify(r.barrier)); const n = asked.filter((x) => x === LINKS("bulk-referring-domains")).length; return `min ${r.barrier.min}, median ${r.barrier.median}; ${n} bulk calls in all`; });
await check("top pages (Labs)", async () => { const r = await run("domain", { domain: "acme.com", limit: 1000 }); if (!r.pages.length || r.pages[0].keywords == null || r.pagesTotal == null) throw new Error("pages"); return `${r.pages.length} pages of ${r.pagesTotal}, first: ${r.pages[0].etv} visits, ${r.pages[0].keywords} keywords`; });
await check("links", async () => { const r = await run("links", { domain: "acme.com", competitors: ["semrush.com"] }, p.id); if (!r.backlinks.length || !r.referringDomains.length || !r.anchors.length || !r.pages.length || !r.history.length || !r.newLost.length) throw new Error("empty section"); return `${r.backlinks.length} backlinks (${r.totals.backlinks} total), ${r.referringDomains.length} domains, ${r.anchors.length} anchors, ${r.history.length} history points, compare ${r.compare.length}`; });
await check("link gap", async () => { const r = await run("linkgap", { domain: "acme.com", competitors: ["julius.ai", "thebricks.com"] }, p.id); if (!r.rows.length || r.rows[0].count < 1) throw new Error("no rows"); return `${r.rows.length} sites (${r.total} total), top ${r.rows[0].domain} links to ${r.rows[0].count}`; });
await check("ai mentions", async () => { const r = await run("mentions", { target: "acme.com" }); if (!r.questions.length || !r.citedDomains.length || !r.topPages.length) throw new Error("empty"); return `${r.mentions} mentions, ${r.questions.length} questions, top cited ${r.citedDomains[0].domain}, you flagged: ${r.citedDomains.some((d) => d.you)}`; });
await check("local grid", async () => { const r = await run("local", { business: "Third Wheel Coffee San Francisco", keyword: "coffee shop", size: 3 }, p.id); if (r.grid.length !== 9 || r.avgRank == null) throw new Error(JSON.stringify(r).slice(0, 200)); return `${r.business.title}: avg rank ${r.avgRank}, top 3 at ${r.top3}/${r.total}, ${r.competitors.length} competitors`; });
await check("lighthouse", async () => { const { lighthouse } = await import("./lib/audit.mjs"); const r = await lighthouse("https://www.acme.com/"); if (!r.scores || r.scores.performance == null || !r.failed.length) throw new Error(JSON.stringify(r).slice(0, 200)); return `performance ${r.scores.performance}, seo ${r.scores.seo}, LCP ${r.lcp} ms, ${r.failed.length} failed checks`; });
await check("keyword lists", async () => {
  const L = await import("./lib/lists.mjs");
  const l = await L.createList("Test list"); const n = await L.addKeywords(l.id, [{ keyword: "SEO Tool", volume: 100, kd: 20 }, "ahrefs alternative"]);
  await L.addKeywords(l.id, ["seo tool"]); // must keep the metrics
  const rows = await L.listRows(l.id); if (rows.length !== 2 || rows.find((r) => r.keyword === "seo tool").volume !== 100) throw new Error(JSON.stringify(rows));
  const ref = await L.refreshList(l.id); const who = await L.listCompetitors(l.id);
  return `${n} added, ${ref.refreshed} refreshed, ${who.domains.length} ranking domains`;
});
await check("mcp", async () => {
  const M = await import("./lib/mcp.mjs");
  const tk = await M.createToken("test");
  const call = async (headers, body) => { let code = 0, out = ""; const res = { setHeader() {}, writeHead(c) { code = c; }, end(s) { out = s || ""; } }; await M.mcpRoute({ method: "POST", headers }, res, async () => body); return { code, json: out ? JSON.parse(out) : null }; };
  const no = await call({}, { jsonrpc: "2.0", id: 1, method: "tools/list" }); if (no.code !== 401) throw new Error(`no token → ${no.code}`);
  const bad = await call({ authorization: "Bearer seo_" + "0".repeat(48) }, { jsonrpc: "2.0", id: 1, method: "tools/list" }); if (bad.code !== 401) throw new Error(`bad token → ${bad.code}`);
  const H = { authorization: `Bearer ${tk.token}` };
  const init = await call(H, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }); if (!init.json.result.serverInfo) throw new Error("initialize");
  const tools = (await call(H, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json.result.tools;
  const lp = await call(H, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_projects", arguments: {} } });
  const projects = JSON.parse(lp.json.result.content[0].text); if (!projects.length) throw new Error("no projects");
  const rk = await call(H, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "rank_tracker", arguments: { project_id: p.id } } }); if (rk.json.result.isError) throw new Error(rk.json.result.content[0].text);
  const note = await call(H, { jsonrpc: "2.0", method: "notifications/initialized" }); if (note.code !== 202) throw new Error(`notification → ${note.code}`);
  await M.revokeToken(tk.id); const gone = await call(H, { jsonrpc: "2.0", id: 5, method: "tools/list" }); if (gone.code !== 401) throw new Error("revoked token still works");
  return `${tools.length} tools; 401 without, with a wrong and with a revoked token`;
});
await check("cache", async () => { const before = asked.length; await run("serp", { keyword: "best seo tool", domain: "acme.com" }); if (asked.length !== before) throw new Error(`${asked.length - before} uncached calls`); return "repeat run made 0 calls"; });
await check("spending", async () => {
  const r = await one("SELECT sum(usd)::float usd, count(*)::int n FROM spending WHERE job_id IS NOT NULL"), j = await one("SELECT sum(usd)::float usd FROM jobs");
  if (!(r.usd > 0) || Math.abs(r.usd - j.usd) > 1e-9) throw new Error(`${r.usd} in the ledger, ${j.usd} on the jobs`);
  return `${r.n} rows, $${r.usd.toFixed(3)}, the same as on the jobs`;
});
await check("audit parse", async () => {
  const { RULES } = await import("./lib/audit.mjs");
  return `${Object.keys(RULES).length} rules`;
});

// ---------- review fixes ----------
await check("test db is in memory", async () => { if (process.env.DATABASE_URL) throw new Error("DATABASE_URL still set"); });
await check("new projects: weekly paid work off", async () => {
  const x = await one("INSERT INTO projects (name, domain) VALUES ('x', 'x.com') RETURNING weekly_audit, weekly_ai");
  if (x.weekly_audit || x.weekly_ai) throw new Error(JSON.stringify(x));
  return "weekly_audit and weekly_ai default to false";
});
await check("cli job is inserted running", async () => {
  const j = await enqueue("keywords", { seed: "x" }, null, { running: true });
  if (j.status !== "running" || !j.heartbeat_at) throw new Error(JSON.stringify(j));
  const free = await one("SELECT id FROM jobs WHERE id = $1 AND (status = 'queued' OR (status = 'running' AND heartbeat_at < now() - interval '2 minutes'))", [j.id]);
  if (free) throw new Error("worker could claim it");
  await pool.query("UPDATE jobs SET status = 'done' WHERE id = $1", [j.id]);
  return "the worker's claim query does not match it";
});
await check("same lookup at once pays once", async () => {
  const T = await import("./lib/tools.mjs");
  const { searchPage } = await import("@app/client/seo");
  override["litescrape /google/search"] = async () => { await new Promise((r) => setTimeout(r, 50)); return fx("google_search"); };
  const count = async () => (await one("SELECT count(*)::int c FROM spending")).c;
  const before = await count(), n = asked.length;
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => T.find({}, "test", searchPage({ q: "inflight test" }))));
  override = {};
  if (asked.length - n !== 1 || (await count()) - before !== 1 || a !== b || b !== c) throw new Error(`${asked.length - n} calls, ${(await count()) - before} ledger rows`);
  return "3 callers, 1 call, 1 ledger row";
});
await check("backups fill in, and the run says so", async () => {
  override["ahrefs /site-explorer/organic-keywords"] = () => ({ keywords: [{ keyword: "backup keyword", volume: 10, cpc: 100, keyword_difficulty: 5, best_position: 2, best_position_url: "https://backup.com/", sum_traffic: 3 }] });
  const r = await without([LABS("ranked-keywords"), LABS("relevant-pages"), LABS("competitors-domain")], () => run("domain", { domain: "backup.com" }));
  override = {};
  if (r.partial !== "Ahrefs" || r.keywords[0].keyword !== "backup keyword" || r.keywords[0].cpc !== 1 || !r.pages.length) throw new Error(JSON.stringify(r).slice(0, 300));
  return "Ahrefs keywords, pages worked out from them";
});
await check("a run stops at its spending limit", async () => {
  const { estimate, spendingLimit } = await import("./lib/prices.mjs");
  const cost = { domain: 0.244, keywords: 0.17, serp: 0.037, links: 0.25, mentions: 0.54, local: 0.004 };
  for (const [k, v] of Object.entries(cost)) if (Math.abs(estimate(k, {}) - v) > v * 0.15) throw new Error(`${k}: ${estimate(k, {})}`);
  const j = await enqueue("mentions", { target: "limit.com" }, null, { running: true });
  await pool.query("UPDATE jobs SET usd = $2 WHERE id = $1", [j.id, spendingLimit(estimate("mentions"))]);
  const n = asked.length;
  const e = await runJob(await one("SELECT * FROM jobs WHERE id = $1", [j.id])).then(() => null, (x) => x.message);
  if (!/spending limit/.test(e || "") || asked.length !== n) throw new Error(`${e}, ${asked.length - n} calls`);
  return "a job that started over with its limit spent asked nothing more";
});
await check("not ranking needs a second source", async () => {
  const { checkKeyword } = await import("./lib/rank.mjs");
  const site = { domain: "second.com", competitors: [], location: 2840, rank_depth: 20 };
  override["crawl4ai /web/serp"] = () => ({ rows: [{ position: 7, title: "S", url: "https://www.second.com/p" }] });
  const a = await checkKeyword(site, "second source", {});
  if (a.position !== 7) throw new Error(JSON.stringify(a.position));
  override = {}; asked = [];
  const b = await checkKeyword(site, "second source two", {}, 14);
  if (b.position !== null || asked.at(-1) !== "serpapi /google/search") throw new Error(`${b.position} ${asked}`);
  const e = await without(["litescrape /google/search", "crawl4ai /web/serp", "serpapi /google/search"], () => checkKeyword(site, "all down", {}).then(() => null, (x) => x.message));
  if (!e) throw new Error("an outage was written down as not ranking");
  return "found by the second source; page 2 asked again after a drop from 14; an outage is an error";
});
await check("Search Console + GA4 from Google", async () => {
  const G = await import("./lib/gsc.mjs");
  const off = await G.gscReport({ gsc_site: "sc-domain:acme.com" }); if (off.connected) throw new Error("connected without a login");
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({ type: "authorized_user", client_id: "x", client_secret: "y", refresh_token: "z" });
  const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  google["oauth2.googleapis.com/token"] = () => ({ access_token: "t", expires_in: 3600 });
  google["/searchAnalytics/query"] = (b) => {
    const d = b.dimensions.join(), recent = b.endDate >= day(4);
    const row = (keys, clicks, impressions, position) => ({ keys, clicks, impressions, ctr: 0, position });
    if (d === "date") return { rows: Array.from({ length: 20 }, (_, i) => row([day(3 + i)], i < 7 ? 10 : 5, 100, 8)) };
    if (d === "query") return { rows: recent ? [row(["crm for gyms"], 2, 500, 11.26), row(["acme login"], 90, 900, 9), row(["gym tool"], 1, 50, 6)] : [row(["gym tool"], 9, 80, 4)] };
    if (d === "page") return { rows: [row(["https://acme.com/a"], 60, 700, 9)] };
    return { rows: [row(["crm for gyms", "https://acme.com/a"], 2, 400, 11), row(["crm for gyms", "https://acme.com/b"], 0, 100, 30)] };
  };
  google["webmasters/v3/sites"] = () => ({ siteEntry: [{ siteUrl: "https://acme.com/", permissionLevel: "siteOwner" }, { siteUrl: "sc-domain:acme.com", permissionLevel: "siteOwner" }] });
  google["accountSummaries"] = () => ({ accountSummaries: [{ displayName: "Acme", propertySummaries: [{ property: "properties/9", displayName: "acme.com" }] }] });
  google[":runReport"] = (b) => ({ rows: [{ dimensionValues: b.dimensions.map((x) => ({ value: x.name === "pagePath" ? "/a" : "google / organic" })), metricValues: b.metrics.map((x) => ({ value: x.name === "engagementRate" ? "0.5" : "7" })) }] });
  try {
    const d = await G.detect("acme.com"); if (d.gsc_site !== "sc-domain:acme.com" || d.ga4_property !== "properties/9") throw new Error(JSON.stringify(d));
    const r = await G.gscReport({ id: 1, domain: "acme.com", brand_terms: [], ...d }, { days: 7 });
    const say = (x) => { throw new Error(`${x}: ${JSON.stringify(r).slice(0, 700)}`); };
    if (r.to !== day(3) || r.totals.cur.clicks !== 70 || r.totals.prev.clicks !== 35 || r.daily.length !== 7) say("periods");
    if (r.almostThere.length !== 1 || r.almostThere[0].query !== "crm for gyms" || r.almostThere[0].position !== 11.3 || r.almostThere[0].page !== "https://acme.com/a") say("almost there");
    if (r.lost.length !== 1 || r.lost[0].change !== -8) say("lost");
    if (r.cannibal.length !== 1 || r.cannibal[0].pages !== 2) say("cannibal");
    if (r.pages[0].queries !== 1 || r.pages[0].sessions !== 7 || r.ga4.organicSessions !== 7) say("pages + GA4");
    const top = await G.topQueries({ ...d }, 2); if (top.join() !== "acme login,crm for gyms") throw new Error(top.join());
    return "both periods end on the last day with data; brand queries left out";
  } finally { delete process.env.GOOGLE_CREDENTIALS; for (const k of Object.keys(google)) delete google[k]; }
});
await check("AI run: all failed = error", async () => {
  await without(["anyapi /chatgpt.search", "cloro /chatgpt/ask", "dataforseo /ai/chatgpt-search"], async () => {
    await run("ai", { runs: 1, engines: ["chatgpt"] }, p.id).then(() => { throw new Error("job finished"); }, (e) => { if (!/every AI request failed/.test(e.message)) throw e; });
    const j = await one("SELECT status FROM jobs WHERE kind = 'ai' ORDER BY id DESC LIMIT 1"); if (j.status !== "error") throw new Error(j.status);
  });
  return "job status error, not a 0% rate";
});
await check("AI run: partial failure is shown", async () => {
  return without(["anyapi /chatgpt.search", "cloro /chatgpt/ask", "dataforseo /ai/chatgpt-search"], async () => {
    const r = await run("ai", { runs: 1, engines: ["chatgpt", "claude"] }, p.id);
    if (r.failed !== 1 || r.runs !== 1 || !r.errors.length) throw new Error(JSON.stringify({ failed: r.failed, runs: r.runs }));
    const { summary } = await import("./lib/ai.mjs");
    const s = await summary(p); if (s.failed !== 1) throw new Error(`page summary failed = ${s.failed}`);
    return `1 failed, 1 counted; page summary says ${s.failed} failed`;
  });
});
await check("language", async () => {
  const { langOf, locOf } = await import("./lib/seo.mjs");
  const cases = [[langOf("", 2276), "de"], [langOf(undefined, 2840), "en"], [langOf("es", 2840), "es"], [langOf("xx", 2250), "fr"], [langOf(null, 2076), "pt"], [String(locOf(9999)), "2840"]];
  const bad = cases.filter(([a, b]) => a !== b); if (bad.length) throw new Error(JSON.stringify(bad));
  let sent = null;
  override[LABS("keyword-overview")] = (i) => { sent = i; return fx("keyword_overview"); };
  const L = await import("./lib/lists.mjs");
  const l = await L.createList("de list"); await L.addKeywords(l.id, ["seo werkzeug"]); await L.refreshList(l.id, { loc: 2276 });
  override = {};
  if (!sent || sent.language_code !== "de" || sent.location_code !== 2276) throw new Error(JSON.stringify(sent));
  return "location default + explicit language reach DataForSEO";
});
await check("crawler blocks private hosts", async () => {
  const A = await import("./lib/audit.mjs");
  const priv = ["127.0.0.1", "10.0.0.5", "169.254.169.254", "172.31.255.1", "192.168.0.1", "100.64.0.1", "0.0.0.0", "::1", "fd12::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:a9fe:a9fe"];
  const pub = ["8.8.8.8", "1.1.1.1", "2606:4700::1111"];
  const wrong = [...priv.filter((x) => !A.privateIp(x)), ...pub.filter((x) => A.privateIp(x))]; if (wrong.length) throw new Error(`misclassified ${wrong}`);
  for (const u of ["http://localhost/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "file:///etc/passwd", "http://foo.internal/"]) {
    const ok = await A.assertPublicUrl(u).then(() => true, () => false); if (ok) throw new Error(`allowed ${u}`);
  }
  // A test site on 127.0.0.1 (let through for the test) that redirects to the metadata address, and lists a private sitemap.
  const http = await import("node:http");
  const srv = http.createServer((req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }); return res.end(); }
    if (req.url === "/robots.txt") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("User-agent: *\nSitemap: http://127.0.0.2:9/sitemap.xml\n"); }
    res.writeHead(200, { "content-type": "text/html" }); res.end("<html><head><title>t</title></head><body><a href='/go'>go</a></body></html>");
  }).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  A.guardAllow.add(origin);
  try {
    const home = await A.get(origin + "/"); if (home.status !== 200) throw new Error("allowed test origin failed");
    const hop = await A.get(origin + "/go", { redirect: "follow" }).then(() => "followed", (e) => e.message);
    if (!/blocked/.test(hop)) throw new Error(`redirect hop: ${hop}`);
    const chain = await A.fetchChain(origin + "/go").then(() => "followed", (e) => e.message);
    if (!/blocked/.test(chain)) throw new Error(`fetchChain hop: ${chain}`);
    const sm = await A.get("http://127.0.0.2:9/sitemap.xml").then(() => "fetched", (e) => e.message);
    if (!/blocked/.test(sm)) throw new Error(`sitemap: ${sm}`);
  } finally { A.guardAllow.delete(origin); srv.close(); }
  const audit = await run("audit", { domain: "localhost" }).then(() => "ran", (e) => e.message);
  if (!/blocked/.test(audit)) throw new Error(`audit of localhost: ${audit}`);
  return `${priv.length} private + ${pub.length} public addresses, redirect hop, sitemap and localhost audit blocked`;
});
await check("save to list keeps its anchor", async () => {
  const src = readFileSync(new URL("./ui/app.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("async function saveToList"), src.indexOf("const rankB"));
  const iAnchor = fn.indexOf("const anchor = e.currentTarget"), iAwait = fn.indexOf("await api(");
  if (iAnchor < 0 || iAnchor > iAwait || !/\], anchor\);\s*\}$/.test(fn.trim())) throw new Error("anchor is not saved before the await, or not passed to menu()");
  return "button saved before the await and passed to menu()";
});
await pool.end();
console.log(fails ? `${fails} FAILED` : "ALL PASS");
process.exit(fails ? 1 : 0);
