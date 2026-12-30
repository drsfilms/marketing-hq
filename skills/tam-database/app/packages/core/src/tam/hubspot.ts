import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql, type Kysely } from "kysely";
import { projectRoot } from "../config";
import type { Database } from "../db/types";

// Reading HubSpot. hubspot-sync.ts copies what the app needs from HubSpot's API into the hs_* tables of this
// database, and every query here reads those tables: hs_company, hs_deal, hs_contact, hs_note (each a jsonb of
// HubSpot properties) and hs_link (which companies a deal, contact or note belongs to).
//
// HubSpot portals differ: custom properties (competitor_used, closed_lost_reason, …) exist in one portal and not
// in another. A query reads any property with hf(name, alias), which is NULL when the portal does not have it, so
// the same SQL runs everywhere.

type SignupField = { property?: string; label?: string };
type HubspotConfig = {
  portal_id?: string;
  signup_form_id?: string;
  min_companies?: number;
  lifecycle_stages?: Record<string, string[]>;
  signup_fields?: { score?: SignupField; flag?: SignupField; integration?: SignupField };
  fields?: Partial<Record<CustomField, string>>;
  sales_pipeline_label?: string;
  call_notes?: { host?: string; exclude_markers?: string[]; first_sync_days?: number };
};

/**
 * Portal-specific (custom) HubSpot properties the app reads, by role. clients/hubspot.json `fields` maps each role
 * to the property's internal name (an older "property_" in front is ignored); "" turns a role off. A property the
 * portal does not have reads as NULL, so every default below is safe.
 */
export const CUSTOM_FIELD_DEFAULTS = {
  missing_integration: "missing_integration", //   deal: integration the prospect asked for (free text)
  how_heard: "how_did_you_hear", //                   deal: how they heard / call context summary (free text)
  contact_how_heard: "how_did_you_hear", //           contact: same, on the contact
  competition: "competition", //                      deal: competitors in play (free text)
  identify_pain: "pain_points", //                    deal: pain the rep wrote down (free text)
  closed_lost_reason: "closed_lost_reason", //        deal: the rep's lost-reason note (free text)
  lost_reason_picklist: "lost_reason", //             deal: lost-reason picklist (call-taxonomy.ts PICKLIST_REASON)
  competitor_used: "competitor_used", //              deal: competitor they went with
  contact_competitor_used: "competitor_used", //      contact: tool they use today
  competitor_renewal_date: "competitor_renewal_date", // deal: when their competitor contract renews
  business_segment: "business_segment", //            company: segment (ecommerce / saas / …)
  parent_industry: "", //                                      company: a second industry field from an enrichment vendor
  enrich_status: "enrich_status", //                  company: vendor enrichment status ("Enriched" = trusted firmographics)
} as const;
export type CustomField = keyof typeof CUSTOM_FIELD_DEFAULTS;

let config: HubspotConfig | null = null;
function readConfig(): HubspotConfig {
  if (config) return config;
  config = JSON.parse(readFileSync(join(projectRoot(), "clients", "hubspot.json"), "utf8")) as HubspotConfig;
  return config;
}

const plain = (name: string) => name.trim().replace(/^property_/, "");

/** True when HubSpot can be read: a token is set, or an earlier sync has filled the tables. */
export async function hubspotReady(db: Kysely<Database>): Promise<boolean> {
  return Boolean(process.env.HUBSPOT_TOKEN?.trim()) || hubspotSynced(db);
}

/** True once hubspot-sync.ts has copied the companies. Until then "not in HubSpot" cannot be told from "not read yet". */
export async function hubspotSynced(db: Kysely<Database>): Promise<boolean> {
  return (await sql`select 1 from hs_company union all select 1 from app_settings where key = 'hubspot_sync' and value ? 'companies_full_at' limit 1`.execute(db)).rows.length > 0;
}

/** The HubSpot form id whose submissions count as product signups ("" = none). */
export function signupFormId(): string {
  const id = String(readConfig().signup_form_id || "");
  return /^[A-Za-z0-9-]*$/.test(id) ? id : "";
}

/**
 * HubSpot contact properties the product writes for a signup (clients/hubspot.json signup_fields): a number
 * (score), a yes/no (flag) and the integration they connected. Each is optional: unset = not read.
 * Returns the property name and a label for the UI.
 */
export function signupField(kind: "score" | "flag" | "integration"): { property: string | null; label: string } {
  const f = readConfig().signup_fields?.[kind] ?? {};
  const prop = plain(String(f.property ?? ""));
  const fallback = { score: "Product score", flag: "Product flag", integration: "Connected integration" }[kind];
  return { property: /^[a-z0-9_]+$/.test(prop) ? prop : null, label: String(f.label ?? "").trim() || fallback };
}

/** Link to a HubSpot company record, or null when clients/hubspot.json has no portal_id. */
export function hubspotRecordUrl(companyId: string | null | undefined): string | null {
  const portal = String(readConfig().portal_id ?? "").trim();
  if (!companyId || !/^\d+$/.test(portal)) return null;
  return `https://app.hubspot.com/contacts/${portal}/record/0-2/${encodeURIComponent(companyId)}`;
}

/** With fewer HubSpot companies than this, stages and names already on accounts are left alone: it is treated as an outage. */
export function minCompanies(): number {
  const n = Number(readConfig().min_companies);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

/** Portal-specific lifecyclestage values per app stage (clients/hubspot.json). */
export function lifecycleStageOverrides(): Record<string, string[]> {
  const m = readConfig().lifecycle_stages ?? {};
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, (Array.isArray(v) ? v : [v]).map(String)]));
}

/** The HubSpot property for a role, or null when the role is turned off ("" in clients/hubspot.json). */
export function customField(role: CustomField): string | null {
  const name = plain(String(readConfig().fields?.[role] ?? CUSTOM_FIELD_DEFAULTS[role]));
  if (!name) return null;
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`clients/hubspot.json: fields.${role} must be a plain HubSpot property name`);
  return name;
}

/** SQL for a HubSpot property of an hs_* row, as text: hf("domain", "c") → (c.properties->>'domain'). NULL when unknown or empty. */
export function hf(name: string, alias = ""): string {
  if (!/^[a-z0-9_]+$/.test(name) || !/^[a-z0-9_]*$/.test(alias)) throw new Error(`bad HubSpot property ${name}`);
  return `(${alias && `${alias}.`}properties->>'${name}')`;
}

/** hf() for a custom-property role, or NULL when the role is turned off. */
export function hcf(role: CustomField, alias = ""): string {
  const name = customField(role);
  return name ? hf(name, alias) : "null::text";
}

/** hf() as a number; NULL when the text is not one. */
export function hnum(name: string, alias = ""): string {
  const v = hf(name, alias);
  return `(case when ${v} ~ '^-?[0-9]{1,18}([.][0-9]+)?([eE][+]?[0-9]{1,2})?$' then ${v}::float8 end)`;
}

/** hf() as a time; NULL when the text is not a date. HubSpot gives 2026-10-01T10:00:00Z, or 2026-10-01 for a day. */
export function htime(name: string, alias = ""): string {
  const v = hf(name, alias);
  return `(case when ${v} ~ '^[0-9]{4}-[01][0-9]-[0-3][0-9](T[0-2][0-9]:[0-5][0-9](:[0-5][0-9]([.][0-9]+)?)?Z?)?$' then (${v} || case when ${v} ~ 'T.*[0-9]$' then 'Z' else '' end)::timestamptz end)`;
}

/** Deal pipeline label that lost-deal reads are limited to ("" = every pipeline). */
export function salesPipelineLabel(): string {
  const label = String(readConfig().sales_pipeline_label ?? "").trim();
  if (label && !/^[A-Za-z0-9 _&()\/.-]{1,80}$/.test(label)) throw new Error("clients/hubspot.json: sales_pipeline_label has characters that are not allowed");
  return label;
}

/**
 * Which HubSpot notes are recorded sales calls: notes whose body contains `host` (the meeting recorder's link,
 * default app.fireflies.ai) and none of `exclude_markers` (e.g. headings of AI research notes). Values are checked
 * so they can be inlined into SQL. `firstSyncDays` is how far back the first sync reads notes (default 2 years).
 */
export function callNoteConfig(): { host: string; markers: string[]; firstSyncDays: number } {
  const c = readConfig().call_notes ?? {};
  const host = String(c.host ?? "app.fireflies.ai").trim().toLowerCase();
  if (!/^[a-z0-9.-]{3,100}$/.test(host)) throw new Error("clients/hubspot.json: call_notes.host must be a plain host name");
  const markers = (c.exclude_markers ?? []).map((m) => String(m).trim()).filter(Boolean);
  for (const m of markers) if (!/^[A-Za-z0-9 _-]{2,60}$/.test(m)) throw new Error(`clients/hubspot.json: call_notes.exclude_markers entry "${m}" may hold only letters, digits, spaces, _ and -`);
  const days = Number(c.first_sync_days);
  return { host, markers, firstSyncDays: Number.isFinite(days) && days >= 1 ? Math.round(days) : 730 };
}

/** callNoteConfig() applied to one note body, the same test as call-intel.ts salesCallNoteFilter() in SQL. */
export function isCallNote(body: string | null | undefined): boolean {
  const { host, markers } = callNoteConfig();
  const text = (body ?? "").toLowerCase();
  return text.includes(host) && !markers.some((m) => text.includes(m.toLowerCase()));
}

/** Test hook: use this config instead of clients/hubspot.json. */
export function setHubspotConfigForTest(cfg: HubspotConfig | null): void {
  config = cfg;
  configVersion++;
}
/** Bumped whenever the config changes, so derived maps can rebuild. */
export let configVersion = 0;
