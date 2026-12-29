import { searchAnalytics } from "@app/client/google";
import { getDb } from "../db/index";
import { fetchPageMetrics28d, last28Days, searchConsoleSite } from "./refresh-gsc";
import { messageOf } from "./runs";
import { loadSettings } from "./settings";

// The numbers above the queue: how the articles from here do in Google, next to the whole site.

export interface SeoMetrics {
  /** The Search Console property that was read. null: Google is not connected. */
  property: string | null;
  error?: string;
  /** Articles on the site whose address is known. */
  published: number;
  /** Those with an impression in 28 days. A page with impressions is in Google's index; one without may be too. */
  seen: number;
  impressions: number;
  clicks: number;
  site: { impressions: number; clicks: number } | null;
}

const KEEP = 3_600_000;
const shared = globalThis as unknown as { __seoMetrics?: { key: string; at: number; value: SeoMetrics } };

export async function loadSeoMetrics(): Promise<SeoMetrics> {
  const settings = await loadSettings();
  const rows = await getDb().selectFrom("seo_articles").select("public_url").where("status", "=", "published").where("public_url", "is not", null).orderBy("id").execute();
  const urls = rows.map((r) => r.public_url as string);
  const empty: SeoMetrics = { property: null, published: urls.length, seen: 0, impressions: 0, clicks: 0, site: null };
  const key = JSON.stringify([settings.searchConsoleSite, settings.client.siteUrl, urls]);
  if (shared.__seoMetrics?.key === key && Date.now() - shared.__seoMetrics.at < KEEP) return shared.__seoMetrics.value;
  try {
    const property = await searchConsoleSite(settings);
    if (!property) return empty;
    const [pages, [total]] = await Promise.all([fetchPageMetrics28d(property, urls), searchAnalytics(property, { ...last28Days(), dimensions: [] })]);
    const ours = [...pages.values()];
    const sum = (pick: (m: (typeof ours)[number]) => number | null) => ours.reduce((n, m) => n + (pick(m) ?? 0), 0);
    const value: SeoMetrics = {
      ...empty, property,
      seen: ours.filter((m) => (m.impressions_28d ?? 0) > 0).length,
      impressions: sum((m) => m.impressions_28d),
      clicks: sum((m) => m.clicks_28d),
      site: { impressions: total?.impressions ?? 0, clicks: total?.clicks ?? 0 },
    };
    shared.__seoMetrics = { key, at: Date.now(), value };
    return value;
  } catch (error) {
    return { ...empty, error: messageOf(error) };
  }
}
