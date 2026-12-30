import { connected, searchAnalytics, searchSites } from "@app/client/google";
import { hostnameOf, urlVariants, type GscMetrics } from "./refresh";
import type { Settings } from "./settings";

// Google Search Console, asked directly and free (GOOGLE_CREDENTIALS). Without it the refresh still works, only without
// impressions, and the page says so.

export interface GscQueryRow {
  query: string;
  impressions_28d: number;
  clicks_28d: number;
  avg_position_28d: number;
}

const DAY = 86_400_000;
/** The last 28 days that Google has whole. */
export function last28Days(now = new Date()): { start: string; end: string } {
  const day = (ago: number) => new Date(now.getTime() - ago * DAY).toISOString().slice(0, 10);
  return { start: day(29), end: day(2) };
}

/** The property that covers a site: its domain property, or the longest address the site starts with. */
export function pickSite(sites: string[], siteUrl: string): string | null {
  const host = hostnameOf(siteUrl);
  if (!host) return null;
  const domains = sites.filter((s) => s.startsWith("sc-domain:")).filter((s) => host === s.slice(10) || host.endsWith(`.${s.slice(10)}`));
  const prefixes = sites.filter((s) => /^https?:/.test(s) && hostnameOf(s) === host);
  const longest = (list: string[]) => [...list].sort((a, b) => b.length - a.length)[0];
  return longest(domains) ?? longest(prefixes) ?? null;
}

/** null when Google is not connected. Throws when it is but no property covers the site. */
export async function searchConsoleSite(settings: Settings): Promise<string | null> {
  if (!connected()) return null;
  if (settings.searchConsoleSite) return settings.searchConsoleSite;
  const site = pickSite(await searchSites(), settings.client.siteUrl);
  if (!site) throw new Error(`Google is connected, but this account has no Search Console property for ${settings.client.siteUrl || "the website (not set yet)"}.`);
  return site;
}

function addMetrics(existing: GscMetrics | undefined, row: GscMetrics): GscMetrics {
  if (
    !existing ||
    existing.impressions_28d == null ||
    row.impressions_28d == null
  ) {
    return row;
  }
  const impressions = existing.impressions_28d + row.impressions_28d;
  const clicks = (existing.clicks_28d ?? 0) + (row.clicks_28d ?? 0);
  const weighted =
    impressions > 0
      ? ((existing.avg_position_28d ?? 0) * existing.impressions_28d +
          (row.avg_position_28d ?? 0) * row.impressions_28d) /
        impressions
      : 0;
  return {
    impressions_28d: impressions,
    clicks_28d: clicks,
    ctr_28d: impressions > 0 ? clicks / impressions : 0,
    avg_position_28d: weighted,
  };
}

/** The last 28 days of each address. The keys are the addresses asked about. The refresh writes nothing when this throws. */
export async function fetchPageMetrics28d(site: string, publicUrls: string[]): Promise<Map<string, GscMetrics>> {
  const out = new Map<string, GscMetrics>();
  if (!publicUrls.length) return out;
  const owner = new Map<string, string>();
  for (const url of publicUrls) for (const variant of urlVariants(url)) if (!owner.has(variant)) owner.set(variant, url);
  for (const row of await searchAnalytics(site, { ...last28Days(), dimensions: ["page"] })) {
    const url = owner.get(row.page ?? "");
    if (url) out.set(url, addMetrics(out.get(url), { impressions_28d: row.impressions, clicks_28d: row.clicks, ctr_28d: row.ctr, avg_position_28d: row.position }));
  }
  return out;
}

/** The searches that bring one article its impressions. */
export async function fetchQueriesForPage(site: string, publicUrl: string): Promise<GscQueryRow[]> {
  const rows = await Promise.all(urlVariants(publicUrl).map((expression) =>
    searchAnalytics(site, { ...last28Days(), dimensions: ["query"], filters: [{ dimension: "page", operator: "equals", expression }], limit: 20 })));
  return rows.flat()
    .map((r) => ({ query: r.query ?? "", impressions_28d: r.impressions, clicks_28d: r.clicks, avg_position_28d: r.position }))
    .sort((a, b) => b.impressions_28d - a.impressions_28d).slice(0, 20);
}
