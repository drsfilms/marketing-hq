// What the agent's `tools` command can do (sandbox/tools.mjs sends the call here). Each tool is a lookup of the shared
// client: it goes through Monid, asks the cheapest endpoint first and has its backups. The rest of Monid's catalog is
// open through discover, inspect and run. Every call is held to the run's budget and booked on the run.
import * as client from "@app/client";
import * as steps from "@app/client/steps";
import * as seo from "@app/client/seo";
import * as google from "@app/client/google";
import { makeImage, imageUsd } from "@app/client/images";
import { download } from "@app/client/files";
import { book } from "./spend.mjs";

const { CallError } = client;
const usage = (message) => Object.assign(new Error(message), { usage: true });
const market = { country: "text", language: "text" };

// name: { help, args: { name: type }, eg: example values, routes(args) | run(args, ctx), pos, when }
// A type that ends in ! is required. `pos` arguments come first without a --name (1 when not said).
const TOOLS = {
  // the web
  search: { help: "Google results", args: { q: "text!", num: "number", ...market }, eg: { q: "best crm for startups" }, routes: steps.webSearch },
  serp: { help: "a whole Google results page: positions, questions, AI Overview, page features", args: { q: "text!", location: "text", ...market }, eg: { q: "crm software" }, routes: seo.searchPage },
  answer: { help: "a short answer to a question, with sources", args: { question: "text!" }, eg: { question: "who owns figma" }, routes: (a) => steps.answer(a.question) },
  news: { help: "news articles", args: { q: "text!", num: "number", ...market }, eg: { q: "openai" }, routes: steps.news },
  page: { help: "the text of a web page", args: { url: "text!", chars: "number" }, eg: { url: "https://example.com" }, routes: (a) => steps.page(a.url, { chars: a.chars }) },
  screenshot: { help: "a full-page picture of a web page; needs --out page.png", args: { url: "text!", width: "number" }, eg: { url: "https://example.com" }, routes: (a) => steps.screenshot(a.url, { width: a.width }), file: (o) => download(o.url) },
  // what people say
  reddit: { help: "Reddit posts", args: { q: "text!", num: "number" }, eg: { q: "notion alternatives" }, routes: (a) => steps.redditSearch(a.q, a) },
  "reddit-comments": { help: "the comments of a Reddit post", args: { url: "text!", num: "number" }, eg: { url: "https://www.reddit.com/r/x/comments/1/y" }, routes: (a) => steps.redditComments(a.url, a) },
  youtube: { help: "YouTube videos", args: { q: "text!", num: "number" }, eg: { q: "notion review" }, routes: (a) => steps.youtubeSearch(a.q, a) },
  "youtube-comments": { help: "the comments of a YouTube video", args: { url: "text!", num: "number" }, eg: { url: "https://youtu.be/dQw4w9WgXcQ" }, routes: (a) => steps.youtubeComments(a.url, a) },
  "linkedin-posts": { help: "LinkedIn posts about something", args: { q: "text!", num: "number" }, eg: { q: "ai sales" }, routes: (a) => steps.linkedinPosts(a.q, a) },
  threads: { help: "Threads posts", args: { q: "text!", num: "number" }, eg: { q: "indie hackers" }, routes: (a) => steps.threadsPosts(a.q, a) },
  // companies and people
  company: { help: "facts about a company from its domain (--full: more, dearer)", args: { domain: "text!", full: "flag" }, eg: { domain: "figma.com" }, routes: (a) => steps.company(a.domain, { full: a.full }) },
  companies: { help: "find companies by a short description, under 12 words", args: { query: "text!", countries: "list", min: "number", max: "number", limit: "number" }, eg: { query: "payroll software for restaurants" }, routes: steps.findCompanies },
  maps: { help: "local businesses from Google Maps", args: { query: "text!", location: "text!", limit: "number" }, eg: { query: "dentist", location: "Austin, TX" }, routes: steps.maps },
  "linkedin-company": { help: "a company's LinkedIn page", args: { url: "text!" }, eg: { url: "https://www.linkedin.com/company/figma" }, routes: (a) => steps.linkedinCompany(a.url) },
  tech: { help: "the software a website runs on", args: { domain: "text!" }, eg: { domain: "figma.com" }, routes: (a) => steps.techStack(a.domain) },
  funding: { help: "a company's funding rounds", args: { domain: "text!" }, eg: { domain: "figma.com" }, routes: (a) => steps.funding(a.domain) },
  jobs: { help: "a company's open jobs", args: { domain: "text!", days: "number", titles: "list", limit: "number" }, eg: { domain: "figma.com" }, routes: steps.jobs },
  people: { help: "find people at companies", args: { domains: "list!", titles: "list", levels: "list", countries: "list", limit: "number" }, eg: { domains: ["figma.com"], limit: 10 }, routes: steps.findPeople },
  profile: { help: "a person's LinkedIn profile", args: { url: "text!" }, eg: { url: "https://www.linkedin.com/in/x" }, routes: (a) => steps.linkedinProfile(a.url) },
  email: { help: "a person's work email; give --first, --last and --domain, or --linkedin", pos: 0, args: { first: "text", last: "text", domain: "text", linkedin: "text" }, eg: { first: "Ada", last: "Doe", domain: "figma.com" }, routes: (a) => steps.findEmail({ firstName: a.first, lastName: a.last, domain: a.domain, linkedin: a.linkedin }) },
  verify: { help: "does an email address work? Only `ok` is safe to write to", args: { email: "text!" }, eg: { email: "ada@figma.com" }, routes: (a) => steps.verifyEmail(a.email) },
  phone: { help: "a person's phone number (dear)", pos: 0, args: { first: "text", last: "text", domain: "text", linkedin: "text" }, eg: { linkedin: "https://www.linkedin.com/in/x" }, routes: (a) => steps.findPhone({ firstName: a.first, lastName: a.last, domain: a.domain, linkedin: a.linkedin }) },
  // search and AI visibility
  keywords: { help: "keyword ideas with volume and difficulty", args: { keyword: "text!", limit: "number", ...market }, eg: { keyword: "crm" }, routes: seo.keywordIdeas },
  volumes: { help: "search volume, price and difficulty of the keywords you name", args: { keywords: "list!", ...market }, eg: { keywords: ["crm"] }, routes: seo.keywordMetrics },
  rankings: { help: "the keywords a site ranks for", args: { domain: "text!", limit: "number", ...market }, eg: { domain: "figma.com" }, routes: seo.rankedKeywords },
  traffic: { help: "a site's estimated visits and search traffic", args: { domain: "text!" }, eg: { domain: "figma.com" }, routes: (a) => steps.siteTraffic(a.domain) },
  competitors: { help: "sites that rank for the same keywords", args: { domain: "text!", limit: "number", ...market }, eg: { domain: "figma.com" }, routes: seo.searchCompetitors },
  "top-pages": { help: "a site's pages with the most search traffic", args: { domain: "text!", limit: "number", ...market }, eg: { domain: "figma.com" }, routes: seo.topPages },
  "backlink-summary": { help: "how many links and sites point to a site", args: { target: "text!" }, eg: { target: "figma.com" }, routes: (a) => seo.backlinkSummary(a.target) },
  backlinks: { help: "links that point to a site or page", args: { target: "text!", limit: "number", dofollow: "flag" }, eg: { target: "figma.com" }, routes: seo.backlinks },
  "ask-ai": { help: `what an AI assistant tells its users: ${seo.ASSISTANTS.map((x) => x.id).join(", ")}`, pos: 2, args: { assistant: "text!", prompt: "text!", ...market }, eg: { assistant: "chatgpt", prompt: "best crm for startups" }, routes: ({ assistant, prompt, ...m }) => {
    if (!seo.ASSISTANTS.some((x) => x.id === assistant)) throw usage(`assistant is one of ${seo.ASSISTANTS.map((x) => x.id).join(", ")}`);
    return seo.askAssistant(assistant, prompt, m);
  } },
  "search-sites": { help: "the connected Google Search Console sites", when: google.connected, args: {}, run: async () => ({ output: await google.searchSites(), usd: 0 }) },
  "search-console": { help: "Search Console data; dimensions: date, query, page, country, device; days are YYYY-MM-DD", when: google.connected, args: { site: "text!", start: "text!", end: "text!", dimensions: "list", limit: "number" }, run: async ({ site, ...o }) => ({ output: await google.searchAnalytics(site, o), usd: 0 }) },
  "analytics-properties": { help: "the connected Google Analytics properties", when: google.connected, args: {}, run: async () => ({ output: await google.analyticsProperties(), usd: 0 }) },
  analytics: { help: "a Google Analytics report; metrics and dimensions have their GA4 names; start and end are YYYY-MM-DD or a word such as 28daysAgo", when: google.connected, args: { property: "text!", metrics: "list!", start: "text!", end: "text!", dimensions: "list", limit: "number" }, run: async ({ property, ...o }) => ({ output: await google.analyticsReport(property, o), usd: 0 }) },
  // media
  transcribe: { help: "speech to text, word by word with times; a file here or an https link", args: { url: "text!", seconds: "number", language: "text", speakers: "flag" }, eg: { url: "https://example.com/a.mp3", seconds: 600 }, routes: steps.transcribe },
  image: {
    help: "make a picture, or change the ones in --images (files here or https links); needs --out picture.png; --final uses the better model; the same words give the same picture again",
    args: { prompt: "text!", images: "list", width: "number", height: "number", final: "flag" },
    price: () => imageUsd({ step: "ad.draft", width: 1024, height: 1024 }),
    run: async ({ final, ...o }, { key, budget }) => {
      const r = await makeImage({ step: final ? "ad.final" : "ad.draft", width: 1024, height: 1024, ...o }, { key, budget });
      return { output: { model: r.model }, usd: r.usd, file: r.data };
    },
  },
  // the rest of the catalog
  discover: { help: "search the catalog of more than a thousand paid endpoints for anything not listed here", args: { query: "text!" }, run: async (a) => ({ output: (await client.discover(a.query)).map((e) => ({ provider: e.provider, endpoint: e.endpoint, what: e.description || e.summary, price: e.price })), usd: 0 }) },
  inspect: { help: "one endpoint's inputs and price; always read this before `run`", pos: 2, args: { provider: "text!", endpoint: "text!" }, run: async (a) => ({ output: await client.inspect(a.provider, a.endpoint), usd: 0 }) },
  run: {
    help: `call an endpoint: tools run <provider> <endpoint> '{"body":{…}}' (or query, path) --max <US dollars>`,
    pos: 3,
    args: { provider: "text!", endpoint: "text!", input: "json!", max: "number!" },
    run: runEndpoint,
  },
};

// The first word of an endpoint's description says what it does. Only these look things up or make something new; any
// other word (Send, Post, Buy, Create, Delete, Update, Pay, Call…) can change something outside, so it needs the
// setting `actions`.
const LOOKS = new Set(("analyze autocomplete benchmark browse calculate capture check classify compare convert count crawl describe detect discover download enrich " +
  "estimate extract fetch find generate get gets identify latest list look lookup measure page predict preview price pull query read render resolve retrieve return returns " +
  "scrape score search show summarize take track transcribe translate verify view weather").split(" "));
export const looksOnly = (endpoint) => LOOKS.has(/[a-z]+/i.exec(endpoint.description || endpoint.summary || "")?.[0].toLowerCase());

async function runEndpoint({ provider, endpoint, input, max }, { key, budget, settings }) {
  const about = await client.inspect(provider, endpoint);
  if (!settings.actions && !looksOnly(about)) {
    throw usage(`"${about.description || about.summary || endpoint}" can act outside this sandbox, and the setting "actions" is off. Tell the requester what you wanted to do; an admin can turn it on on the status page.`);
  }
  const { body, query, path } = input;
  if (!(body || query || path) && Object.keys(input).length) throw usage(`the input is {"body": {…}}, {"query": {…}} or {"path": {…}}, as \`tools inspect\` shows`);
  return client.runFirst([{ provider, endpoint, body, query, path, maxCost: max, timeout: 600 }], { key, budget });
}

const flagOf = (name) => (["__proto__", "constructor"].includes(name) ? null : name);
/** The words of the command line as the tool's arguments. Throws a sentence the agent can act on. */
export function readArgs(name, { words = [], flags = {} }) {
  const tool = Object.hasOwn(TOOLS, name) && (!TOOLS[name].when || TOOLS[name].when()) ? TOOLS[name] : null;
  if (!tool) throw usage(`there is no tool "${name}". Run \`tools\` for the list, or \`tools discover "<what you need>"\`.`);
  const names = Object.keys(tool.args), pos = tool.pos ?? Math.min(1, names.length), given = { ...flags };
  if (words.length > pos && pos !== 1) throw usage(`too many words. Usage: ${usageOf(name)}`);
  if (pos === 1 && words.length) given[names[0]] = words.join(" ");
  else words.forEach((w, i) => { given[names[i]] = w; });
  const out = {};
  for (const [k, v] of Object.entries(given)) {
    const type = flagOf(k) && Object.hasOwn(tool.args, k) ? tool.args[k].replace("!", "") : null;
    if (!type) throw usage(`${name} has no --${k}. Usage: ${usageOf(name)}`);
    if (type === "flag") out[k] = v === true || v === "true";
    else if (type === "list") out[k] = Array.isArray(v) ? v : String(v).split(",").map((x) => x.trim()).filter(Boolean);
    else if (type === "number") {
      out[k] = Number(v);
      if (!Number.isFinite(out[k]) || out[k] < 0 || v === true) throw usage(`--${k} is a number`);
    } else if (type === "json") {
      try { out[k] = JSON.parse(v); } catch { throw usage(`${k} is not valid JSON`); }
      if (!out[k] || typeof out[k] !== "object" || Array.isArray(out[k])) throw usage(`${k} is a JSON object`);
    } else out[k] = v === true ? "" : String(v);
  }
  for (const [k, type] of Object.entries(tool.args)) if (type.endsWith("!") && (out[k] === undefined || out[k] === "" || out[k].length === 0)) throw usage(`${k} is missing. Usage: ${usageOf(name)}`);
  return out;
}

const usageOf = (name) => {
  const tool = TOOLS[name], pos = tool.pos ?? 1;
  return ["tools", name, ...Object.entries(tool.args).map(([k, type], i) => {
    if (i < pos) return type === "json!" ? `'<${k}>'` : /^(text|list)/.test(type) && pos === 1 ? `"<${k}>"` : `<${k}>`;
    const s = type === "flag" ? `--${k}` : `--${k} ${type.startsWith("list") ? "a,b" : type.startsWith("number") ? "n" : "…"}`;
    return type.endsWith("!") ? s : `[${s}]`;
  })].join(" ");
};

const dollars = (usd) => (usd === 0 ? "free" : usd < 0.001 ? "under $0.001" : `about $${Number(usd.toPrecision(2))}`);
let list;
/** The list for the handbook and for `tools` with no words. The price is that of the first endpoint asked. */
export async function toolGuide() {
  const all = Object.entries(TOOLS).filter(([, t]) => !t.when || t.when());
  const key = all.length;
  if (list?.key === key) return list.text;
  const lines = [];
  let complete = true;
  for (const [name, t] of all) {
    let price = "";
    // a price that cannot be looked up now costs nobody their answer: it is asked for again next time
    if (t.price) price = await t.price().then(dollars, () => ((complete = false), "a few cents"));
    else if (t.routes) price = dollars(t.routes(t.eg)[0].maxCost);
    else if (name !== "run") price = "free";
    lines.push(`- \`${usageOf(name)}\`: ${t.help}${price ? ` (${price})` : ""}`);
  }
  const text = lines.join("\n");
  if (complete) list = { key, text };
  return text;
}

/** One call of the agent → { output, usd, file? }. `ctx`: { d, run, budget, settings }. Books what it cost, also when it failed. */
export async function callTool(name, words, ctx) {
  const args = readArgs(name, words), tool = TOOLS[name];
  const how = { key: `${ctx.run.id}:${name}`, budget: ctx.budget, settings: ctx.settings };
  try {
    let r;
    if (tool.run) r = await tool.run(args, how);
    else {
      const routes = tool.routes(args);
      if (!routes.length) throw usage(`that is not enough to look it up. Usage: ${usageOf(name)}`);
      r = await client.lookup(routes, how);
    }
    await book(ctx.d, ctx.run.id, "tool", r.usd, name === "run" ? `${args.provider} ${args.endpoint}` : name);
    const file = r.file || (tool.file && r.output ? await tool.file(r.output) : undefined);
    return { output: r.output, usd: r.usd, file };
  } catch (e) {
    if (e instanceof CallError) await book(ctx.d, ctx.run.id, "tool", e.usd, `${name} (failed)`);
    throw e;
  }
}
