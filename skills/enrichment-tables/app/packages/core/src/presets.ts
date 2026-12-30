// Enrichment library: the "Add enrichment" menu. Each entry is one lookup of the shared client (@app/client/steps),
// with its backup endpoints behind it.
//
//   inputs  form fields; `match` guesses which table column to map in by name
//   routes  the endpoints for these inputs, first choice first. An empty list means "not enough to go on"
//   shape   what is saved in the cell's JSON, when it is not the answer itself
//   pick    path(s) to the main value shown in the cell (first non-empty wins)
//   outputs suggested "add as column" fields (path inside the cell's JSON)
//   kind    email | phone: which waterfalls the preset can join. A waterfall step asks only the preset's own provider;
//           the other steps are its backups
//   rate    the usual price of one row in US dollars (Monid, 2026-12-29). What was really paid is saved per cell
//
// Anything not listed works through the "Custom endpoint" preset (any Monid provider and endpoint).
import * as steps from "@app/client/steps";
import type { Finder, Who } from "@app/client/steps";
import type { Route } from "./tools";

const FIRST = /^(first|first ?name|given)/i;
const LAST = /^(last|last ?name|surname|family)/i;
const DOMAIN = [/domain$/i, /(website|site|url)$/i]; // a "domain" column beats a "website" column
const COMPANY = /^(company|company ?name|organization|org|account|employer)$/i;
const LINKEDIN = /linkedin/i;
const EMAIL = /e-?mail/i;

type Inputs = Record<string, string>;
type Input = { key: string; label: string; required?: boolean; default?: string; match?: RegExp | RegExp[] };
type Output = { name: string; path: string };
export type Preset = {
  id: string; name: string; category: string; kind?: string; rate: number; desc: string; inputs: Input[]; pick: string[]; outputs: Output[];
  local?: boolean; routes: (i: Inputs) => Route[]; shape?: (output: any) => unknown;
};

const FINDERS: Finder[] = ["anymailfinder", "datalegion", "outbound", "hunter", "apollo"];
// This finder first, then the others for when it is down. Nothing when it cannot use what the row has.
const finder = (name: Finder) => (i: Inputs): Route[] => {
  const who = i as Who;
  return steps.EMAIL[name](who) ? steps.findEmail(who, [name, ...FINDERS.filter((f) => f !== name)]) : [];
};
const firstName: Input = { key: "firstName", label: "First name", match: FIRST };
const lastName: Input = { key: "lastName", label: "Last name", match: LAST };
const domain: Input = { key: "domain", label: "Company domain", match: DOMAIN };
const company: Input = { key: "company", label: "Company name", match: COMPANY };
const linkedin: Input = { key: "linkedin", label: "LinkedIn profile URL", match: LINKEDIN };
const must = (i: Input): Input => ({ ...i, required: true });
const emailOutputs: Output[] = [{ name: "Email", path: "email" }, { name: "Email status", path: "status" }, { name: "Title", path: "title" }, { name: "LinkedIn", path: "linkedin" }];
const companyOutputs: Output[] = [
  { name: "Company name", path: "name" }, { name: "Industry", path: "industry" }, { name: "Employees", path: "employees" }, { name: "Size", path: "size" },
  { name: "Founded", path: "founded" }, { name: "Company LinkedIn", path: "linkedin" }, { name: "HQ city", path: "city" }, { name: "HQ country", path: "country" }, { name: "Description", path: "description" },
];
const site = (fn: (domain: string, i: Inputs) => Route[]) => (i: Inputs) => { const d = steps.domainOf(i.domain); return d ? fn(d, i) : []; };
const list = (s: unknown, sep: string | RegExp = ",") => String(s || "").split(sep).map((x) => x.trim()).filter(Boolean);
const upTo = (v: string | undefined, usual: number, max: number) => Math.max(1, Math.min(Number(v) || usual, max));
const results = (rows: unknown) => ({ results: rows });

export const PRESETS: Preset[] = [
  // ---------- People: find emails ----------
  {
    id: "column_value", name: "Use a value already in the table", category: "People", kind: "email", rate: 0,
    desc: "Free waterfall step: take an email (or phone) the table already has, then verify it.",
    inputs: [{ key: "value", label: "Column", match: EMAIL, required: true }],
    pick: ["value"], outputs: [], local: true, routes: () => [],
  },
  {
    id: "anymail_email", name: "Find work email (Anymail Finder)", category: "People", kind: "email", rate: 0.0195,
    desc: "Name + company domain, or a LinkedIn URL → a work email that is already checked. Paid only when one is found.",
    inputs: [firstName, lastName, domain, company, linkedin], pick: ["email"], outputs: emailOutputs, routes: finder("anymailfinder"),
  },
  {
    id: "datalegion_email", name: "Find work email (Data Legion)", category: "People", kind: "email", rate: 0.01,
    desc: "Name + company → work email and title from a database. The cheapest finder; a miss is free.",
    inputs: [must(firstName), must(lastName), domain, company], pick: ["email"], outputs: emailOutputs, routes: finder("datalegion"),
  },
  {
    id: "outbound_email", name: "Find work email (outbound.dev)", category: "People", kind: "email", rate: 0.02,
    desc: "LinkedIn URL, or name + company → work email. Paid only when one is found.",
    inputs: [firstName, lastName, domain, company, linkedin], pick: ["email"], outputs: emailOutputs, routes: finder("outbound"),
  },
  {
    id: "hunter_email", name: "Find work email (Hunter)", category: "People", kind: "email", rate: 0.0245,
    desc: "Name + company domain → work email from public pages and the company's address pattern.",
    inputs: [must(firstName), must(lastName), must(domain)], pick: ["email"], outputs: emailOutputs, routes: finder("hunter"),
  },
  {
    id: "apollo_email", name: "Find email (Apollo)", category: "People", kind: "email", rate: 0.026,
    desc: "Name + company, a LinkedIn URL, or the Apollo id from a lead search → email, full name and title.",
    inputs: [firstName, lastName, domain, company, linkedin, { key: "apolloId", label: "Apollo person id", match: /apollo ?id/i }],
    pick: ["email"], outputs: [...emailOutputs, { name: "Full name", path: "name" }, { name: "Company domain", path: "domain" }], routes: finder("apollo"),
  },
  {
    id: "verify_email", name: "Verify email", category: "People", kind: "verify", rate: 0.0039,
    desc: "ok / catch_all / unknown / invalid / disposable. Use before you send.",
    inputs: [{ key: "email", label: "Email", match: EMAIL, required: true }],
    pick: ["status"], outputs: [{ name: "Email result", path: "status" }], routes: (i) => steps.verifyEmail(i.email!), shape: (status) => ({ status }),
  },
  // ---------- People: phones + profiles ----------
  {
    id: "outbound_phone", name: "Find phone (outbound.dev)", category: "People", kind: "phone", rate: 0.05,
    desc: "LinkedIn URL, or name + company → phone number. Paid only when one is found.",
    inputs: [firstName, lastName, domain, company, linkedin], pick: ["phone"], outputs: [],
    routes: (i) => steps.findPhone(i as Who).sort((a, b) => Number(b.provider === "outbound.dev") - Number(a.provider === "outbound.dev")),
  },
  {
    id: "aiark_phone", name: "Find mobile phone (AI Ark)", category: "People", kind: "phone", rate: 0.084,
    desc: "LinkedIn URL, or name + company domain → mobile number. Every lookup is paid, found or not.",
    inputs: [firstName, lastName, domain, linkedin], pick: ["phone"], outputs: [],
    routes: (i) => { const r = steps.findPhone(i as Who); return r.some((x) => x.provider === "anyapi") ? r.reverse() : []; },
  },
  {
    id: "linkedin_profile", name: "LinkedIn profile", category: "People", rate: 0.0015,
    desc: "Public LinkedIn profile: headline, about, current job, location.",
    inputs: [must(linkedin)], pick: ["headline", "title"],
    outputs: [
      { name: "Headline", path: "headline" }, { name: "Title", path: "title" }, { name: "Current company", path: "company" },
      { name: "About", path: "about" }, { name: "Location", path: "location" }, { name: "Followers", path: "followers" },
    ],
    routes: (i) => steps.linkedinProfile(i.linkedin!),
  },
  {
    id: "role_finder", name: "Find person by role", category: "People", rate: 0.0019,
    desc: "Company + job title → the person in that seat (e.g. Head of Marketing at acme.com).",
    inputs: [{ key: "title", label: "Job title", default: "Head of Marketing", required: true }, must(domain)],
    pick: ["name"], outputs: [{ name: "Full name", path: "name" }, { name: "First name", path: "firstName" }, { name: "Last name", path: "lastName" }, { name: "Title", path: "title" }, { name: "LinkedIn", path: "linkedin" }],
    routes: site((d, i) => steps.findPeople({ domains: [d], about: `with a job title like "${i.title}"`, limit: 1 })), shape: (rows) => rows[0] ?? null,
  },
  // ---------- Companies ----------
  {
    id: "company", name: "Enrich company (basics)", category: "Companies", rate: 0.01,
    desc: "Domain → name, industry, size, founding year, location, LinkedIn.",
    inputs: [must(domain)], pick: ["name"], outputs: companyOutputs, routes: site((d) => steps.company(d)),
  },
  {
    id: "apollo_company", name: "Enrich company (full)", category: "Companies", rate: 0.026,
    desc: "Domain → the basics plus headcount, revenue, funding, technologies, phone.",
    inputs: [must(domain)], pick: ["name"],
    outputs: [...companyOutputs, { name: "Revenue", path: "revenueText" }, { name: "Total funding", path: "funding" }, { name: "Latest round", path: "stage" }, { name: "Company phone", path: "phone" }],
    routes: site((d) => steps.company(d, { full: true })),
  },
  {
    id: "linkedin_company", name: "LinkedIn company page", category: "Companies", rate: 0.0019,
    desc: "Public LinkedIn company page: size, followers, industry, about.",
    inputs: [{ key: "url", label: "LinkedIn company URL", match: LINKEDIN, required: true }],
    pick: ["name"], outputs: [{ name: "Employees", path: "employees" }, { name: "Industry", path: "industry" }, { name: "Followers", path: "followers" }, { name: "Website", path: "website" }, { name: "About", path: "description" }],
    routes: (i) => steps.linkedinCompany(i.url!),
  },
  {
    id: "tech_stack", name: "Tech stack", category: "Companies", rate: 0.0098,
    desc: "Technologies a site runs (CMS, analytics, ads pixels, ecommerce).",
    inputs: [must(domain)], pick: ["technologies"], outputs: [], routes: site((d) => steps.techStack(d)), shape: (technologies) => ({ technologies }),
  },
  {
    id: "funding", name: "Company funding", category: "Companies", rate: 0.012,
    desc: "Funding rounds, newest first, with the investors.",
    inputs: [must(domain)], pick: ["latest.stage"],
    outputs: [{ name: "Latest round", path: "latest.stage" }, { name: "Latest round date", path: "latest.date" }, { name: "Latest round USD", path: "latest.usd" }, { name: "Total raised USD", path: "total" }],
    routes: site((d) => steps.funding(d)),
    shape: (rounds) => (rounds.length ? { latest: rounds[0], total: rounds.reduce((sum: number, r: { usd?: number }) => sum + (r.usd || 0), 0), rounds } : null),
  },
  {
    id: "seo_overview", name: "SEO traffic overview", category: "Companies", rate: 0.0121,
    desc: "Organic keywords and estimated monthly Google traffic (US) of a domain.",
    inputs: [must(domain)], pick: ["traffic", "visits"],
    outputs: [{ name: "Organic traffic", path: "traffic" }, { name: "Organic keywords", path: "keywords" }, { name: "Top 10 keywords", path: "top10" }], routes: site((d) => steps.siteTraffic(d)),
  },
  // ---------- Web ----------
  {
    id: "google_search", name: "Google search", category: "Web", rate: 0.0004,
    desc: "Top Google results for a query. Use {{Columns}} inside the query.",
    inputs: [{ key: "q", label: "Query", default: "{{Company}} linkedin", required: true }, { key: "num", label: "Results", default: "10" }],
    pick: ["results.0.url"],
    outputs: [{ name: "Top result URL", path: "results.0.url" }, { name: "Top result title", path: "results.0.title" }, { name: "Top result snippet", path: "results.0.snippet" }],
    routes: (i) => steps.webSearch({ q: i.q!, num: upTo(i.num, 10, 100) }), shape: results,
  },
  {
    id: "google_news", name: "Google News", category: "Web", rate: 0.0002,
    desc: "Recent news for a company or person.",
    inputs: [{ key: "q", label: "Query", default: "{{Company}}", required: true }],
    pick: ["results.0.title"], outputs: [{ name: "Latest headline", path: "results.0.title" }, { name: "Latest link", path: "results.0.url" }, { name: "Latest date", path: "results.0.date" }],
    routes: (i) => steps.news({ q: i.q! }), shape: results,
  },
  {
    id: "scrape_page", name: "Read a web page", category: "Web", rate: 0.0002,
    desc: "Page text of a URL. Feed it to an AI column.",
    inputs: [{ key: "url", label: "URL", match: DOMAIN, required: true }], pick: ["text"], outputs: [{ name: "Page title", path: "title" }], routes: (i) => steps.page(i.url!),
  },
  {
    id: "exa_answer", name: "Answer a question from the web", category: "Web", rate: 0.005,
    desc: "One-line answer with citations, e.g. \"Who is the CEO of {{Company}}?\"",
    inputs: [{ key: "query", label: "Question", default: "What does {{Company}} sell?", required: true }], pick: ["answer"], outputs: [{ name: "Answer", path: "answer" }], routes: (i) => steps.answer(i.query!),
  },
  // ---------- Custom ----------
  {
    id: "custom", name: "Custom endpoint", category: "Custom", rate: 0,
    desc: "Any Monid provider and endpoint, with your own JSON input and price limit. Use {{Column}} in values.",
    inputs: [], pick: [], outputs: [], routes: () => [],
  },
];

export const byId: Record<string, Preset> = Object.fromEntries(PRESETS.map((p) => [p.id, p]));

/** The one route of a custom column. `input` is its rendered JSON. */
export function customRoute(tool: unknown, input: unknown, maxUsd: unknown): Route {
  const [provider, endpoint, ...rest] = String(tool || "").trim().split(/\s+/);
  if (!provider || !endpoint?.startsWith("/") || rest.length) throw new Error('custom endpoint: write the provider and the endpoint, like "exa /answer"');
  if (!(Number(maxUsd) >= 0) || maxUsd === "" || maxUsd == null) throw new Error("custom endpoint: set the most one row may cost, in dollars");
  const parts = input && typeof input === "object" && !Array.isArray(input) ? Object.keys(input) : ["?"];
  if (parts.some((k) => !["body", "query", "path"].includes(k))) throw new Error('custom endpoint: the input is {"body": {…}, "query": {…}, "path": {…}}, each one optional');
  return { provider, endpoint, maxCost: Number(maxUsd), ...(input as object) };
}

// The most one row can cost: every endpoint of the entry asked once, at its limit.
const EXAMPLE: Inputs = { firstName: "Ann", lastName: "Lee", name: "Ann Lee", domain: "example.com", company: "Example", linkedin: "https://www.linkedin.com/in/example", apolloId: "", title: "CEO", url: "https://example.com", q: "example", num: "10", query: "example", email: "ann@example.com" };
const ceiling = (routes: Route[]) => routes.reduce((sum, r) => sum + r.maxCost, 0);
export const VERIFY_RATE = byId.verify_email!.rate;
const VERIFY_LIMIT = ceiling(steps.verifyEmail("a@example.com"));
export const presetLimit = (id: string, { step = false } = {}): number => {
  const routes = byId[id]?.routes(EXAMPLE) || [];
  return step ? (routes[0]?.maxCost || 0) + VERIFY_LIMIT : ceiling(routes);
};

// Lead sources: "Find people / Find places". Each returns rows for the table.
export type Source = {
  id: string; name: string; desc: string; rate: number; rateUnit: string; inputs: Input[]; routes: (i: Inputs) => Route[]; columns: Record<string, string>;
};
export const SOURCES: Source[] = [
  {
    id: "find_people", name: "Find people", rate: 0.0019, rateUnit: "person",
    desc: "People by job title, company, country and size: names, titles, LinkedIn, company data. No emails; add an email waterfall next.",
    inputs: [
      { key: "titles", label: "Job titles (comma separated)", default: "head of marketing, vp marketing, cmo" },
      { key: "domains", label: "Company domains (comma separated, optional)", default: "" },
      { key: "countries", label: "Countries (full names, comma separated, optional)", default: "United States" },
      { key: "about", label: "Anything else, in plain English (optional)", default: "" },
      { key: "limit", label: "Max people (≤100)", default: "25" },
    ],
    routes: (i) => {
      const o = { titles: list(i.titles), domains: list(i.domains), countries: list(i.countries), about: i.about || "", limit: upTo(i.limit, 25, 100) };
      if (!o.titles.length && !o.domains.length && !o.about) throw new Error("name a job title, a company domain, or describe who to find");
      return steps.findPeople(o);
    },
    columns: {
      "First name": "firstName", "Last name": "lastName", "Title": "title", "Company": "company", "Domain": "domain", "LinkedIn": "linkedin",
      "Seniority": "seniority", "Employees": "companySize", "Industry": "industry", "Country": "location",
    },
  },
  {
    id: "apollo_people", name: "Preview people (Apollo, free)", rate: 0, rateUnit: "search",
    desc: "Apollo people search. Free, but last names are hidden; \"Find email (Apollo)\" with the Apollo id reveals a person.",
    inputs: [
      { key: "titles", label: "Job titles (comma separated)", default: "head of marketing" },
      { key: "domains", label: "Company domains (comma separated, optional)", default: "" },
      { key: "countries", label: "Locations (comma separated, optional)", default: "United States" },
      { key: "limit", label: "Max people (≤100)", default: "25" },
    ],
    routes: (i) => steps.previewPeople({ titles: list(i.titles), domains: list(i.domains), countries: list(i.countries), limit: upTo(i.limit, 25, 100) }),
    columns: { "First name": "firstName", "Masked last name": "lastName", "Title": "title", "Company": "company", "Apollo id": "apolloId" },
  },
  {
    id: "google_maps", name: "Find local businesses (Google Maps)", rate: 0.0002, rateUnit: "search",
    desc: "Google Maps places for a search + location: name, website, phone, address, rating.",
    inputs: [
      { key: "query", label: "Search", default: "dentist" },
      { key: "location", label: "Location", default: "Austin, Texas" },
      { key: "limit", label: "Max places (≤100)", default: "50" },
    ],
    routes: (i) => {
      if (!i.query || !i.location) throw new Error("name what to search and where");
      return steps.maps({ query: i.query, location: i.location, limit: upTo(i.limit, 50, 100) });
    },
    columns: {
      "Name": "name", "Category": "category", "Website": "website", "Phone": "phone", "Address": "address", "City": "city", "State": "region",
      "Rating": "rating", "Reviews": "reviews", "Maps URL": "url",
    },
  },
];

export const sourceById: Record<string, Source> = Object.fromEntries(SOURCES.map((s) => [s.id, s]));

// Best default template for each preset input, given the table's column names.
export function guessInputs(preset: { inputs: { key: string; match?: RegExp | RegExp[]; default?: string }[] }, names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const inp of preset.inputs) {
    const pats: RegExp[] = !inp.match ? [] : Array.isArray(inp.match) ? inp.match : [inp.match];
    let hit: string | undefined;
    for (const re of pats) { hit = names.find((n) => re.test(n.trim())); if (hit) break; }
    out[inp.key] = hit ? `{{${hit}}}` : (inp.default || "");
  }
  return out;
}

// Presets as JSON for the UI (regexes and functions stripped). `tool` names the endpoints, in the order they are asked.
const endpoints = (routes: Route[]) => [...new Set(routes.map((r) => `${r.provider} ${r.endpoint}`))].join(", then ");
export function publicPresets() {
  return PRESETS.map(({ routes, shape, inputs, ...p }) => ({
    ...p, tool: endpoints(routes(EXAMPLE)), limit: presetLimit(p.id), stepLimit: presetLimit(p.id, { step: true }),
    inputs: inputs.map(({ match, ...i }) => ({ ...i, match: match ? [match].flat().map((r) => r.source) : [] })),
  }));
}
export function publicSources() {
  // Per person or per search: what every endpoint of the source would cost together.
  return SOURCES.map(({ routes, ...s }) => ({
    ...s, maxRate: ceiling(routes({ ...EXAMPLE, titles: "ceo", domains: "example.com", location: "Austin", limit: "20" })) / (s.rateUnit === "person" ? 20 : 1),
  }));
}
