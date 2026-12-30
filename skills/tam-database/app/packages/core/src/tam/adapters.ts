import { buyerDepartments, competitorPatterns } from "./company";
import { COMPETITORS, COMPETITOR_LABEL } from "./fields";
import { maxUsdOf, TOOLS, type ToolName } from "../tools";
import type { StoreScan } from "./store-scan";

// Provider adapters: how to ask one lookup (tools.ts) for one account, and how its result becomes observations.
// Prices are in tools.ts; `npm run enrich -- prices` compares them with the live catalogue before a plan is approved.

export type Group = "brand_age" | "revenue" | "international" | "competitor_tech" | "firmographics" | "marketplace" | "social";

export const GROUPS: Record<Group, { label: string; fields: string[]; freshnessDays: number }> = {
  brand_age: { label: "Store / brand age", fields: ["store_created_date", "founded_year_est"], freshnessDays: 365 },
  revenue: { label: "Revenue estimate", fields: ["revenue_annual_usd"], freshnessDays: 180 },
  international: { label: "Currency selector / international", fields: ["has_currency_selector", "currencies", "markets", "international_score"], freshnessDays: 180 },
  // One tech_<key> field per competitor in clients/company.json, plus the raw stack.
  competitor_tech: {
    label: COMPETITORS.length ? `Competitor technology (${COMPETITORS.map((c) => COMPETITOR_LABEL[c]).join(", ")})` : "Competitor technology",
    fields: [...COMPETITORS.map((c) => `tech_${c}`), "tech_stack"],
    freshnessDays: 90,
  },
  firmographics: { label: "Firmographics (employees, LinkedIn, founded year)", fields: ["employee_range", "linkedin_url", "founded_year_est"], freshnessDays: 180 },
  marketplace: { label: "Amazon presence", fields: ["marketplace_amazon"], freshnessDays: 90 },
  social: { label: "Instagram followers", fields: ["instagram_followers"], freshnessDays: 180 },
};

export interface AccountForEnrichment {
  id: string;
  domain: string;
  name: string | null;
  platform: string | null;
  hosted_store: boolean;
  tam_segment: string | null;
  instagram_url: string | null;
}

export interface ParsedObservation {
  field: string;
  value: unknown;
  confidence: "confirmed" | "likely" | "estimate" | "reported";
  method: string;
  sourceUrl?: string | null;
  evidence?: unknown;
  eventDate?: string | null;
}

export interface ParseResult {
  observations: ParsedObservation[];
  /** groups the run answered — with a value or a supported negative */
  answered: Group[];
  notes: string[];
}

export interface Adapter {
  key: string;
  toolId: ToolName;
  /** bump when input or parsing changes: a new version is a new work key (no stale reuse) */
  inputVersion: number;
  groups: Group[];
  /** list price per call, USD */
  unitUsd: number;
  /** worst-case charge for one call (covers per-result billing), USD */
  maxUsd: number;
  applies(a: AccountForEnrichment): boolean;
  /** narrows `groups` per account (default: every group) */
  covers?(a: AccountForEnrichment, g: Group): boolean;
  input(a: AccountForEnrichment, groups: Group[]): Record<string, unknown>;
  parse(result: unknown, a: AccountForEnrichment): ParseResult;
}

function competitorObservations(names: string[], method: string): ParsedObservation[] {
  const obs: ParsedObservation[] = [];
  for (const [comp, re] of Object.entries(competitorPatterns())) {
    const hits = names.filter((n) => re.test(n));
    // A no-match is NOT proof of non-use: only positive detections are written.
    if (hits.length) obs.push({ field: `tech_${comp}`, value: "likely", confidence: "likely", method, evidence: { matched: [...new Set(hits)].slice(0, 5) } });
  }
  return obs;
}

const priced = (toolId: ToolName) => ({ toolId, unitUsd: TOOLS[toolId].usd, maxUsd: maxUsdOf(toolId) });

// ---------------------------------------------------------------------------

export const storeScan: Adapter = {
  key: "store_scan",
  ...priced("store_scan"),
  inputVersion: 1,
  groups: ["revenue", "international"],
  applies: (a) => (a.platform ?? "").toLowerCase().includes("shopify"),
  input: (a, groups) => ({ domain: a.domain, revenue: groups.includes("revenue") }),
  parse(result) {
    const scan = result as StoreScan | null;
    if (!scan) return { observations: [], answered: [], notes: ["empty result"] };
    const obs: ParsedObservation[] = [];
    const answered: Group[] = [];
    if (scan.revenue) {
      const { annual_usd, ...evidence } = scan.revenue;
      obs.push({ field: "revenue_annual_usd", value: annual_usd, confidence: "estimate", method: "Visits × 2% × 1.5 products at the store's median price", evidence });
      answered.push("revenue");
    }
    if (scan.page) {
      const method = "The store's own homepage";
      obs.push({ field: "has_currency_selector", value: scan.page.switcher, confidence: "estimate", method });
      if (scan.page.markets.length) obs.push({ field: "markets", value: scan.page.markets, confidence: "estimate", method: `${method}; hreflang` });
      answered.push("international");
    }
    return { observations: obs, answered, notes: scan.notes };
  },
};

export const techStack: Adapter = {
  key: "tech_stack",
  ...priced("tech_stack"),
  inputVersion: 1,
  groups: ["competitor_tech"],
  applies: (a) => !a.hosted_store,
  input: (a) => ({ domain: a.domain }),
  parse(result) {
    const names = (result as { technologies?: string[] | null } | null)?.technologies;
    if (!names) return { observations: [], answered: [], notes: ["no technology list returned"] };
    const method = "Website technology scan";
    const list = [...new Set(names.map(String))];
    const obs: ParsedObservation[] = [{ field: "tech_stack", value: list, confidence: "likely", method }, ...competitorObservations(list, method)];
    return { observations: obs, answered: ["competitor_tech"], notes: [list.length ? "website scan: server-side tools are usually invisible (no-match ≠ non-use)" : "no technologies detected"] };
  },
};

/**
 * Funding and growth from an Apollo organization (2026-11-04): stand-ins for revenue and headcount,
 * which lag for young companies. headcount growth is a fraction (0.25 = +25%); buyer team =
 * Apollo's departmental headcount summed over company.json buyer_departments (default marketing).
 */
export function apolloGrowthObservations(org: Record<string, unknown>, method = "Company database (Apollo)"): ParsedObservation[] {
  const obs: ParsedObservation[] = [];
  const stage = typeof org.latest_funding_stage === "string" ? org.latest_funding_stage : null;
  if (stage) obs.push({ field: "latest_funding_stage", value: stage, confidence: "reported", method });
  const date = typeof org.latest_funding_round_date === "string" ? org.latest_funding_round_date.slice(0, 10) : null;
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) obs.push({ field: "latest_funding_date", value: date, confidence: "reported", method, eventDate: date });
  const total = Number(org.total_funding);
  if (Number.isFinite(total) && total > 0) obs.push({ field: "total_funding_usd", value: Math.round(total), confidence: "reported", method });
  for (const [field, key] of [["headcount_growth_6m", "organization_headcount_six_month_growth"], ["headcount_growth_12m", "organization_headcount_twelve_month_growth"]] as const) {
    const v = Number(org[key]);
    if (org[key] !== null && org[key] !== undefined && Number.isFinite(v)) obs.push({ field, value: Math.round(v * 1000) / 1000, confidence: "estimate", method });
  }
  const dept = org.departmental_head_count as Record<string, number> | null | undefined;
  if (dept && typeof dept === "object") {
    const depts = buyerDepartments();
    const size = depts.reduce((n, k) => n + (Number(dept[k]) || 0), 0);
    obs.push({ field: "buyer_team_size", value: size, confidence: "estimate", method: `${method}; ${depts.join(" + ")} departments` });
  }
  return obs;
}

const parseCompany = (result: unknown, a: AccountForEnrichment): ParseResult => {
    const org = (result as { organization?: Record<string, unknown> | null } | null)?.organization;
    const obs: ParsedObservation[] = [];
    const answered = new Set<Group>();
    if (!org || typeof org !== "object") return { observations: [], answered: [], notes: ["no organization returned"] };
    const method = `Company database (${org.source === "datalegion" ? "DataLegion" : "Apollo"})`;
    const emp = Number(org.estimated_num_employees);
    if (Number.isFinite(emp) && emp > 0) { obs.push({ field: "employee_range", value: bucketEmployees(emp), confidence: "estimate", method, evidence: { estimated_num_employees: emp } }); answered.add("firmographics"); }
    if (typeof org.linkedin_url === "string" && org.linkedin_url) { obs.push({ field: "linkedin_url", value: org.linkedin_url, confidence: "likely", method }); answered.add("firmographics"); }
    const fy = Number(org.founded_year);
    if (Number.isFinite(fy) && fy > 1800) { obs.push({ field: "founded_year_est", value: fy, confidence: "estimate", method: `${method}; founded_year` }); answered.add("brand_age"); }
    const rev = Number(org.annual_revenue);
    if (a.tam_segment !== "ecommerce" && Number.isFinite(rev) && rev > 0) {
      obs.push({ field: "revenue_annual_usd", value: Math.round(rev), confidence: "estimate", method: `${method}; annual_revenue`, evidence: { annual_revenue_printed: org.annual_revenue_printed ?? null } });
      answered.add("revenue");
    }
    obs.push(...apolloGrowthObservations(org, method));
    return { observations: obs, answered: [...answered], notes: [] };
};

/** Size, LinkedIn page and founding year: the cheap record. */
export const companyBasics: Adapter = {
  key: "company_basics",
  ...priced("company_basics"),
  inputVersion: 1,
  groups: ["firmographics", "brand_age"],
  applies: (a) => !a.hosted_store,
  input: (a) => ({ domain: a.domain }),
  parse: parseCompany,
};

/** The same with revenue, funding and growth. Ecom revenue comes from Store Leads or the store scan instead. */
export const companyFull: Adapter = {
  key: "company_full",
  ...priced("company_full"),
  inputVersion: 1,
  groups: ["firmographics", "brand_age", "revenue"],
  applies: (a) => !a.hosted_store,
  covers: (a, g) => g !== "revenue" || a.tam_segment !== "ecommerce",
  input: (a) => ({ domain: a.domain }),
  parse: parseCompany,
};

const IG_HANDLE = /instagram\.com\/([A-Za-z0-9_.]{1,30})/i;

export const instagramProfile: Adapter = {
  key: "instagram_profile",
  ...priced("instagram_profile"),
  inputVersion: 2,
  groups: ["social"],
  applies: (a) => !!a.instagram_url && IG_HANDLE.test(a.instagram_url),
  input: (a) => ({ handle: IG_HANDLE.exec(a.instagram_url!)![1] }),
  parse(result) {
    const u = (result as { user?: Record<string, unknown> | null } | null)?.user;
    if (!u || typeof u.followers !== "number") return { observations: [], answered: [], notes: ["Instagram profile not found"] };
    return { observations: [{ field: "instagram_followers", value: u.followers, confidence: "reported", method: `Instagram profile @${String(u.username)}`, evidence: u }], answered: ["social"], notes: [] };
  },
};

// Names too generic to search Amazon with (sheet placeholders that survived import).
const GENERIC_NAME = /^(checkout|cart|shop|store|home|official|online|products?|my account|login|sign in)$/i;

/** Only a brand storefront or a product page on amazon.com counts — not Amazon Pay, AWS, developer docs, etc. */
function isAmazonListing(link: string): boolean {
  try {
    const u = new URL(link);
    if (!/^(www\.)?amazon\.com$/.test(u.hostname)) return false;
    return /^\/(stores\/|dp\/|gp\/product\/|[^/]+\/dp\/)/.test(u.pathname);
  } catch {
    return false;
  }
}

export const amazonSearch: Adapter = {
  key: "amazon_search",
  ...priced("web_search"),
  inputVersion: 1,
  groups: ["marketplace"],
  applies: (a) => !!a.name && a.name.trim().length >= 3 && !GENERIC_NAME.test(a.name.trim()),
  input: (a) => ({ q: `site:amazon.com "${a.name}"` }),
  parse(result, a) {
    const organic = (result as { organic?: { link?: string; title?: string }[] } | null)?.organic ?? [];
    const brand = (a.name ?? "").trim().toLowerCase();
    if (!brand || GENERIC_NAME.test(brand)) return { observations: [], answered: [], notes: ["name too generic to match"] };
    const hits = organic.filter((o) => o.link && isAmazonListing(o.link) && ((o.title ?? "").toLowerCase().includes(brand) || o.link.toLowerCase().includes(brand.replace(/\s+/g, ""))));
    // A search hit is 'possible' until someone verifies the listing is the same brand.
    const obs: ParsedObservation[] = hits.length
      ? [{ field: "marketplace_amazon", value: "possible", confidence: "likely", method: "Google search site:amazon.com — storefront/product page, unverified", sourceUrl: hits[0].link ?? null, evidence: { urls: hits.slice(0, 5).map((h) => h.link) } }]
      : [];
    return { observations: obs, answered: hits.length ? ["marketplace"] : [], notes: hits.length ? [] : ["no matching Amazon storefront/product page (not proof of absence)"] };
  },
};

function bucketEmployees(n: number): string {
  const bands: [number, string][] = [[10, "1-10"], [50, "11-50"], [200, "51-200"], [500, "201-500"], [1000, "501-1,000"], [5000, "1,001-5,000"], [10000, "5,001-10,000"]];
  for (const [max, label] of bands) if (n <= max) return label;
  return "10,001+";
}

export const ADAPTERS: Adapter[] = [storeScan, techStack, companyBasics, companyFull, amazonSearch, instagramProfile];
export const ADAPTER_BY_KEY = new Map(ADAPTERS.map((a) => [a.key, a]));

