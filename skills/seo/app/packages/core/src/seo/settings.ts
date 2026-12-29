import { market } from "@app/client/seo";
import { sql } from "kysely";
import { z } from "zod";
import { getDb } from "../db/index";

// Everything about the brand and the site is a row in the database, edited on the Settings tab or with PUT /api/settings.
// Nothing about a brand is in the code. Secrets are not here: they are the Worker's.

const link = z.string().trim().refine((v) => !v || /^https?:\/\/[^\s"'<>()]+$/i.test(v), "must be an http(s) link");
const whole = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

const settingsSchema = z.object({
  client: z.object({
    name: z.string().trim().max(200),
    siteUrl: link,
    /** How the brand sounds, in its own words. */
    brandVoice: z.string().trim().max(4000),
    audience: z.string().trim().max(4000),
  }),
  content: z.object({
    wordCount: whole(300, 5000),
    ctaText: z.string().trim().max(200).refine((v) => !/[[\]\n]/.test(v), "must be plain text"),
    ctaUrl: link,
  }),
  /** The Google that is asked, and the language the articles are written in. */
  market: z.object({
    country: z.string().trim().toLowerCase().regex(/^[a-z]{2}$/, "must be a two-letter country code"),
    language: z.string().trim().regex(/^[a-z]{2}(-[A-Za-z]{2,4})?$/, "must be a language code such as en"),
  }),
  cms: z.object({
    type: z.enum(["none", "ghost", "wordpress", "strapi"]),
    /** Strapi only: the plural API name, for example "articles". Every Strapi has its own content types. */
    collection: z.string().trim().regex(/^[A-Za-z0-9-]*$/, "must be the API name of the collection"),
    /** Strapi only: how its body field is stored. */
    bodyFormat: z.enum(["blocks", "markdown", "html"]),
    /** Strapi only: the names of its fields. */
    fields: z.object({
      title: z.string().trim().min(1),
      slug: z.string().trim().min(1),
      excerpt: z.string().trim(),
      body: z.string().trim().min(1),
      metaDescription: z.string().trim(),
    }),
    /** Strapi only: where the site shows an article, for example "https://example.com/blog/{slug}". */
    publicUrlPattern: link,
  }),
  /** What happens to an article once it is written: it stays here, goes to the CMS as a draft, or goes live. */
  publish: z.enum(["off", "draft", "live"]),
  /** Articles the daily job writes from the queue. 0 turns it off. */
  daily: whole(0, 10),
  refresh: z.object({
    /** The daily check of published articles: off, only a report, or rewriting them on the site. */
    mode: z.enum(["off", "report", "write"]),
    batch: whole(1, 25),
    thinWords: whole(100, 3000),
    minAgeDays: whole(1, 365),
  }),
  /** A Search Console property. Empty: the one that covers siteUrl is found by itself. */
  searchConsoleSite: z.string().trim().max(300),
});

export type Settings = z.infer<typeof settingsSchema>;

export const DEFAULTS: Settings = {
  client: { name: "", siteUrl: "", brandVoice: "Plain and practical. Short sentences. Real numbers over adjectives.", audience: "" },
  content: { wordCount: 1400, ctaText: "", ctaUrl: "" },
  market: { country: "us", language: "en" },
  cms: { type: "none", collection: "", bodyFormat: "blocks", fields: { title: "title", slug: "slug", excerpt: "excerpt", body: "body", metaDescription: "seoDescription" }, publicUrlPattern: "" },
  publish: "off",
  daily: 0,
  refresh: { mode: "report", batch: 8, thinWords: 500, minAgeDays: 30 },
  searchConsoleSite: "",
};

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain => typeof v === "object" && v !== null && !Array.isArray(v);
function merge(base: unknown, patch: unknown, path = ""): unknown {
  if (!isPlain(base) || !isPlain(patch)) return patch;
  const out: Plain = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in base)) throw new Error(`There is no setting "${path}${key}".`);
    if (value !== undefined) out[key] = merge(base[key], value, `${path}${key}.`);
  }
  return out;
}

export async function loadSettings(): Promise<Settings> {
  const row = await getDb().selectFrom("seo_settings").select("data").where("id", "=", 1).executeTakeFirst();
  if (!row) return DEFAULTS;
  // A setting added by a later version gets its default; one that was removed is dropped.
  const known = (base: unknown, saved: unknown): unknown =>
    isPlain(base) && isPlain(saved) ? Object.fromEntries(Object.keys(base).map((k) => [k, k in saved ? known(base[k], saved[k]) : base[k]])) : saved;
  return settingsSchema.parse(known(DEFAULTS, row.data));
}

/** Changes the settings that `patch` names and leaves the others. */
export async function saveSettings(patch: unknown): Promise<Settings> {
  if (!isPlain(patch)) throw new Error("Settings must be an object.");
  const parsed = settingsSchema.safeParse(merge(await loadSettings(), patch));
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  const next = parsed.data;
  if (market(next.market.country).gl !== next.market.country) throw new Error(`market.country: the search sources do not cover "${next.market.country}"`);
  if (next.cms.type === "strapi" && !next.cms.collection) throw new Error("cms.collection: Strapi needs the API name of its collection, for example articles");
  if (Boolean(next.content.ctaText) !== Boolean(next.content.ctaUrl)) throw new Error("content: the call to action needs both a text and a link");
  const data = sql`${JSON.stringify(next)}::jsonb`;
  await getDb().insertInto("seo_settings").values({ id: 1, data }).onConflict((oc) => oc.column("id").doUpdateSet({ data, updated_at: new Date() })).execute();
  return next;
}

/** What is still missing before an article can be written, in words for the person. */
export function missingSettings(s: Settings): string[] {
  return [
    !s.client.name && "the name of the brand",
    !s.client.siteUrl && "its website",
    !s.client.audience && "who the articles are for",
  ].filter((v): v is string => Boolean(v));
}

export function requireReady(s: Settings): void {
  const missing = missingSettings(s);
  if (missing.length) throw new Error(`Fill in Settings first: ${missing.join(", ")}.`);
}

const LANGUAGES = new Intl.DisplayNames(["en"], { type: "language" });
export const languageName = (code: string): string => LANGUAGES.of(code) || code;

/** The call to action as a markdown link, or null. */
export const ctaLink = (s: Settings): string | null => (s.content.ctaUrl ? `[${s.content.ctaText}](${s.content.ctaUrl})` : null);
