import type { Route } from "@app/client";
import { safeFetchText } from "../net/safe-fetch";
import { fetchHomepage } from "./social";

// What a Shopify store says about itself on its own public pages (free), and a revenue estimate from its visits:
//   visits a month × 2% that buy × an order of 1.5 products at the store's median price × 12.
// It is an order of magnitude, never a figure to quote: the field is always marked "estimate".

const CONVERSION = 0.02;
const ITEMS_PER_ORDER = 1.5;
/** Rough US dollars for one unit. Good enough next to the guesses above; a currency that is not here gives no estimate. */
const USD: Record<string, number> = {
  USD: 1, EUR: 1.16, GBP: 1.33, CAD: 0.72, AUD: 0.66, NZD: 0.58, CHF: 1.25, SEK: 0.106, NOK: 0.1, DKK: 0.155, PLN: 0.27, CZK: 0.048,
  JPY: 0.0065, KRW: 0.0007, INR: 0.0112, SGD: 0.77, HKD: 0.128, TWD: 0.032, MXN: 0.055, BRL: 0.185, ZAR: 0.058, AED: 0.272, SAR: 0.267, ILS: 0.3, TRY: 0.024,
};

export interface StorePage { currency: string | null; switcher: boolean; markets: string[] }
export interface Prices { median: number; currency?: string }
interface Paid { visits(): Promise<{ visits: number; organic?: true } | null>; prices(): Promise<Prices | null> }
export interface StoreScan {
  page: StorePage | null;
  currency: string | null;
  revenue: { annual_usd: number; visits: number; visits_from: "all channels" | "Google only"; median_price: number; currency: string } | null;
  notes: string[];
}

export function readStorePage(html: string): StorePage {
  const currency = /Shopify\.currency\s*=\s*\{[^}]*"active"\s*:\s*"([A-Z]{3})"/.exec(html)?.[1] ?? /"(?:priceCurrency|currencyCode|currency_code)"\s*:\s*"([A-Z]{3})"/.exec(html)?.[1] ?? null;
  // Shopify's own country/currency form, or one of the converter apps.
  const switcher = /action=["'][^"']*\/(?:localization|cart\/update_currency)["']/i.test(html) && /name=["'](?:country_code|currency_code|currency)["']/i.test(html)
    || /currency[-_ ]?(?:selector|switcher|picker|converter)/i.test(html);
  const markets = [...html.matchAll(/hreflang=["'][a-z]{2,3}-([A-Z]{2})["']/gi)].map((m) => m[1].toUpperCase());
  return { currency, switcher, markets: [...new Set(markets)].sort() };
}

/** Median of each product's lowest price. Zero-priced products (samples, gift options) do not count. */
export function medianPrice(products: { price: unknown }[]): number | null {
  const prices = products.map((p) => Number(p.price)).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  return prices.length ? prices[Math.floor(prices.length / 2)] : null;
}

/** The store's own product list. Free, and open on almost every Shopify store. */
async function ownPrices(domain: string): Promise<number | null> {
  try {
    const res = await safeFetchText(`https://${domain}/products.json?limit=50`, { timeoutMs: 15_000, maxBytes: 5_000_000, headers: { "user-agent": "Mozilla/5.0 (compatible; TAMDatabase/1.0)" } });
    const { products } = JSON.parse(res.text) as { products?: { variants?: { price?: string }[] }[] };
    return medianPrice((products ?? []).map((p) => ({ price: Math.min(...(p.variants ?? []).map((v) => Number(v.price)).filter((n) => n > 0)) })));
  } catch { return null; }
}

/** The same list from a provider, for a store that turns our visit away. */
export const storePrices = (domain: string): Route<Prices | null> => ({
  provider: "anyapi", endpoint: "/shopify.products", body: { store: domain }, maxCost: 0.0009,
  pick(o) {
    const items = o?.data?.items ?? o?.items;
    if (!Array.isArray(items)) throw new Error("no product list in the answer");
    const median = medianPrice(items);
    return median === null ? null : { median, currency: items[0]?.currency };
  },
});

export async function scanStore(domain: string, paid: Paid | null): Promise<StoreScan> {
  const home = await fetchHomepage(domain);
  const page = home.ok ? readStorePage(home.html) : null;
  const notes = home.ok ? [] : [home.detail];
  let currency = page?.currency ?? null;
  if (!paid) return { page, currency, revenue: null, notes };

  const own = await ownPrices(domain);
  const bought = own === null || !currency ? await paid.prices().catch(() => null) : null;
  const median = own ?? bought?.median ?? null;
  currency ??= bought?.currency ?? null;
  if (median === null || !currency || !USD[currency]) {
    notes.push(median === null ? "no product prices found, so no revenue estimate" : `prices in ${currency ?? "an unknown currency"}, so no revenue estimate`);
    return { page, currency, revenue: null, notes };
  }
  const seen = await paid.visits();
  if (!seen?.visits) return { page, currency, revenue: null, notes: [...notes, "too few visits to measure, so no revenue estimate"] };
  const annual = seen.visits * CONVERSION * ITEMS_PER_ORDER * median * USD[currency] * 12;
  return { page, currency, notes, revenue: { annual_usd: Math.round(annual), visits: seen.visits, visits_from: seen.organic ? "Google only" : "all channels", median_price: median, currency } };
}
