import { Budget, inspect, type CallError, lookup, type Route } from "@app/client";
import {
  answer, company, domainOf, findEmail, findPeople, first, fundedCompanies, instagramProfile, linkedinCompany, linkedinProfile, siteVisits, techStack, verifyEmail, webSearch,
  type Company, type Finder, type Person,
} from "@app/client/steps";
import { scanStore, storePrices } from "./tam/store-scan";

// Every lookup this app pays for, by name. A tool tries its cheap source first and a backup when that one is down;
// `maxUsd` covers whichever of them answers. The routes and prices are in shared/web/client/steps.js.

/** What a lookup returned (null: the source does not know this one) and what it cost. */
export interface ToolRun { output: unknown; usd: number }
export interface ToolsClient {
  /**
   * The same key with the same input gives the first run's answer again instead of paying twice. Throws ToolPending
   * while the provider is still at it. Any other error carries `usd`, what was spent anyway.
   */
  run(tool: string, input: Record<string, unknown>, options: { key: string; maxUsd: number; timeoutSeconds?: number }): Promise<ToolRun>;
}

/** The provider is still working on it: ask again later with the same key. */
export class ToolPending extends Error {
  name = "ToolPending";
}

type Ask = <T>(routes: Route<T>[], step?: string) => Promise<T | null>;
interface Tool {
  /** USD of a normal call, and the most one call may cost: its dearest source with 15% on top. For people: of one person. */
  usd: number;
  maxUsd: number;
  /** The endpoint whose list price `usd` is. */
  price?: [provider: string, endpoint: string, usd: number];
  run(input: any, ask: Ask): Promise<unknown>;
}

const PEOPLE_PER_SEARCH = 100;
const FINDERS: Finder[] = ["anymailfinder", "datalegion"]; // the dearer ones would pass maxUsd

export const TOOLS = {
  /** { domain } → { technologies } */
  tech_stack: { usd: 0.0098, maxUsd: 0.0138, price: ["jobspipe", "/stack/scan", 0.0098], run: async ({ domain }, ask) => ({ technologies: await ask(techStack(domain)) }) },
  /** { domain } → { organization }, in Apollo's field names. Size, LinkedIn page and founding year only. */
  company_basics: { usd: 0.01, maxUsd: 0.0299, price: ["datalegion", "/company/enrich/base", 0.01], run: async ({ domain }, ask) => ({ organization: organization(await ask(company(domain))) }) },
  /** The same with revenue, funding, headcount growth and departments. */
  company_full: { usd: 0.026, maxUsd: 0.0299, price: ["apollo", "/organizations/enrich", 0.026], run: async ({ domain }, ask) => ({ organization: organization(await ask(company(domain, { full: true }))) }) },
  /** { domain, revenue } → what the store's own pages say (free) and, with `revenue`, an estimate from its visits. See store-scan.ts */
  store_scan: { usd: 0.0006, maxUsd: 0.0149, price: ["everyinfra", "/similarweb/site_traffic", 0.000639], run: ({ domain, revenue }, ask) =>
    scanStore(domain, revenue ? { visits: () => ask(siteVisits(domain)), prices: () => ask([storePrices(domain)], "prices") } : null) },
  /** { handle } → { user } */
  instagram_profile: { usd: 0.0006, maxUsd: 0.0022, price: ["everyinfra", "/instagram/profile", 0.000556], run: async ({ handle }, ask) => ({ user: await ask(instagramProfile(handle)) }) },
  /** { q } → { organic: [{ link, title }] } */
  web_search: { usd: 0.0004, maxUsd: 0.0028, price: ["crawl4ai", "/web/serp", 0.00043], run: async ({ q }, ask) => ({ organic: ((await ask(webSearch({ q }))) ?? []).map((r) => ({ link: r.url, title: r.title })) }) },
  /** { question } → { answer, citations } */
  web_answer: { usd: 0.005, maxUsd: 0.0058, price: ["exa", "/answer", 0.005], run: ({ question }, ask) => ask(answer(question)) },
  /** { domains, titles, startedWithin, limit } → { people }. Billed per person found. */
  find_people: { usd: 0.0019, maxUsd: 0.0023, price: ["fuseai", "/people/search", 0.001875], run: async (input, ask) => ({ people: (await ask(findPeople(input))) ?? [] }) },
  /**
   * { linkedin, employer } → { person: { …, domain } } as LinkedIn has them now. The employer's website costs a second
   * lookup, made only when the name on the profile is not `employer`.
   */
  person_now: { usd: 0.002, maxUsd: 0.008, price: ["anyapi", "/linkedin.profile", 0.002], run: async ({ linkedin, employer }, ask) => {
    const p = await ask(linkedinProfile(linkedin));
    if (!p) return { person: null };
    const same = employer && p.company && sameCompany(p.company, employer);
    const site = !same && p.companyLinkedin ? await ask(linkedinCompany(p.companyLinkedin), "company").catch(() => null) : null; // the name alone still says something
    const person: Person = { name: [p.firstName, p.lastName].filter(Boolean).join(" "), title: p.title ?? p.headline, linkedin, company: p.company, domain: site?.website ? domainOf(site.website) : undefined, started: p.started, location: p.location };
    return { person };
  } },
  /** { name, domain, linkedin } → { email, status, title, linkedin } or null. A miss is free. */
  work_email: { usd: 0.0195, maxUsd: 0.0225, price: ["anymailfinder", "/find-email/person", 0.0195], run: ({ name, ...who }, ask) => {
    const words = String(name || "").trim().split(/\s+/);
    return ask(findEmail({ firstName: words[0], lastName: words.slice(1).join(" "), ...who }, FINDERS));
  } },
  /** { email } → { status }: ok, catch_all, unknown, invalid or disposable */
  verify_email: { usd: 0.0039, maxUsd: 0.0141, price: ["anymailfinder", "/verify-email", 0.0039], run: async ({ email }, ask) => ({ status: await ask(verifyEmail(email)) }) },
  /** { since, countries, page } → { companies, more } */
  funded_companies: { usd: 0.026, maxUsd: 0.0633, price: ["apollo", "/mixed_companies/search", 0.026], run: (input, ask) => ask(fundedCompanies(input)) },
} satisfies Record<string, Tool>;
export type ToolName = keyof typeof TOOLS;

/** What a call may cost at most: a search for people by how many it may bring, anything else by its own limit. */
export const maxUsdOf = (tool: ToolName, people = 1) => Math.round(TOOLS[tool].maxUsd * people * 10_000 + 1e-6) / 10_000;
export { PEOPLE_PER_SEARCH };

const letters = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
export function sameCompany(a: string, b: string): boolean {
  const x = letters(a), y = letters(b);
  return x.length >= 3 && y.length >= 3 && (x.includes(y.slice(0, 8)) || y.includes(x.slice(0, 8)));
}

/** Apollo's record as it is; another source's in Apollo's field names, which is what the parsers read. */
function organization(c: Company | null): Record<string, unknown> | null {
  if (!c) return null;
  if (first(c.raw, "primary_domain", "organization_headcount_six_month_growth", "latest_funding_stage")) return c.raw;
  return {
    name: c.name, primary_domain: c.domain, website_url: c.website, linkedin_url: c.linkedin, industry: c.industry, short_description: c.description, estimated_num_employees: c.employees ?? (parseInt(c.size ?? "", 10) || undefined), company_size: c.size,
    founded_year: c.founded, city: c.city, state: c.state, country: c.country, source: "datalegion",
  };
}

export const tools: ToolsClient = {
  async run(name, input, { key, maxUsd, timeoutSeconds = 120 }) {
    const tool = (TOOLS as Record<string, Tool>)[name];
    if (!tool) throw new Error(`no such lookup: ${name}`);
    const budget = new Budget(maxUsd);
    const ask: Ask = async (routes, step = "") => (await lookup(routes, { key: step ? `${key}|${step}` : key, budget, timeout: timeoutSeconds })).output as never;
    try {
      const output = await tool.run(input, ask);
      return { output, usd: budget.usd };
    } catch (e) {
      if ((e as CallError).code === "WAIT_TIMEOUT") throw new ToolPending((e as Error).message);
      throw Object.assign(e as Error, { usd: budget.usd });
    }
  },
};

/** The prices above against the live catalogue. Free. */
export async function checkPrices(look: typeof inspect = inspect) {
  return Promise.all(Object.entries(TOOLS as Record<string, Tool>).filter(([, t]) => t.price).map(async ([tool, t]) => {
    const [provider, endpoint, codedUsd] = t.price!;
    let liveUsd: number | null = null, note: string | null = null;
    try {
      const p = ((await look(provider, endpoint)) as { price?: { amount?: { value?: number } } }).price;
      liveUsd = p?.amount?.value ?? null;
    } catch (e) { note = (e as Error).message.slice(0, 200); }
    // Cheaper is no reason to stop, and neither is a catalogue that does not answer: every call has its own limit.
    return { tool, source: `${provider} ${endpoint}`, codedUsd, liveUsd, note, changed: liveUsd !== null && liveUsd > codedUsd * 1.05 };
  }));
}
