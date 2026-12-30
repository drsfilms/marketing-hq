import * as hubspot from "@app/client/hubspot";
import type { HubspotQuery, HubspotRecord } from "@app/client/hubspot";
import { sql, type Kysely } from "kysely";
import type { Database } from "../db/types";
import { callNoteConfig, customField, isCallNote, signupField, signupFormId, type CustomField } from "./hubspot";

// HubSpot → the hs_* tables (migration 0025) and crm_owners. Free and read-only: it only ever asks HubSpot for records.
//
//   hourly   owners, and the companies changed since the last run
//   daily    owners, deal pipelines, every company, every deal with its companies, call notes and contacts changed since
//            the last run, and new sign-up form submissions with their contacts
//   weekly   (inside daily) every stored contact and note is checked again, which picks up deletions and moved links
//
// Notes are kept only when they are recorded sales calls (clients/hubspot.json call_notes), and contacts only when a
// configured field or a LinkedIn URL is filled in, or when they signed up. A deleted record is removed here after a full
// pass, unless that pass gave less than half of what is stored: that is an outage, not a mass delete.
//
// Every part can be run again at any time. Each remembers how far it got, so a run that stopped halfway goes on from there.

type DB = Kysely<Database>;
type Table = "hs_company" | "hs_deal" | "hs_contact" | "hs_note";
type LinkType = "deal" | "contact" | "note";

/** The part of the HubSpot client that is used here; tests pass a stand-in. */
export type HubspotSource = Pick<typeof hubspot, "fields" | "pages" | "read" | "linked" | "owners" | "pipelines" | "submissions">;

export const HUBSPOT_SYNC_KEY = "hubspot_sync";
const OVERLAP_MS = 15 * 60_000; // HubSpot's search index is some minutes behind
const WEEK_MS = 6.5 * 86_400_000;

const COMPANY_FIELDS = [
  "name", "domain", "website", "hs_additional_domains", "lifecyclestage", "notes_last_contacted", "hubspot_owner_id", "hs_num_open_deals", "hs_lastmodifieddate",
  "industry", "annualrevenue", "numberofemployees", "type", "hs_country_code", "country", "state", "linkedin_company_page",
];
const DEAL_FIELDS = [
  "dealname", "amount", "pipeline", "closedate", "createdate", "hs_next_step", "hs_is_closed_lost", "hs_is_closed_won",
  "hs_v2_date_entered_closedlost", "hs_v2_date_entered_closedwon",
];
const CONTACT_FIELDS = ["email", "firstname", "lastname", "jobtitle", "hs_linkedin_url", "createdate"];
const NOTE_FIELDS = ["hs_timestamp", "hs_note_body"];

const COMPANY_ROLES: CustomField[] = ["business_segment", "parent_industry", "enrich_status"];
const DEAL_ROLES: CustomField[] = ["missing_integration", "how_heard", "competition", "identify_pain", "closed_lost_reason", "lost_reason_picklist", "competitor_used", "competitor_renewal_date"];
const CONTACT_ROLES: CustomField[] = ["contact_how_heard", "contact_competitor_used"];

/** How far each part got (app_settings hubspot_sync). Times are ISO text. */
export interface HubspotSyncState {
  companies_at?: string; //      changed companies are read from here on
  companies_full_at?: string; // the last pass over every company
  deals_full_at?: string;
  notes_at?: string;
  notes_checked_at?: string;
  notes_config?: string; //      the settings the stored notes were picked with
  contacts_at?: string;
  contacts_checked_at?: string;
  contacts_config?: string;
  pipelines?: Record<string, string>; // deal pipeline id → label
  teams?: Record<string, string>; //     owner team id → name
  last?: { at: string } & HubspotSyncReport;
}

export interface HubspotSyncReport {
  mode: "hourly" | "daily";
  owners: number;
  /** read = given by HubSpot in this run, stored = now in the database, removed = deleted in HubSpot */
  companies: Part;
  deals?: Part;
  notes?: Part;
  contacts?: Part;
  submissions?: { read: number; stored: number };
  /** Custom properties in clients/hubspot.json that this HubSpot account does not have, as object.property. */
  missing: string[];
  warnings: string[];
  /** Parts that failed; what they stored before stays. Owners and companies are not in here: without them the run stops. */
  failed: string[];
}
type Part = { read: number; stored: number; removed: number };

export async function hubspotSyncState(db: DB): Promise<HubspotSyncState> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", HUBSPOT_SYNC_KEY).executeTakeFirst();
  return (row?.value ?? {}) as HubspotSyncState;
}

async function remember(db: DB, state: HubspotSyncState, patch: HubspotSyncState): Promise<void> {
  Object.assign(state, patch);
  await sql`insert into app_settings (key, value, updated_at) values (${HUBSPOT_SYNC_KEY}, ${JSON.stringify(patch)}::jsonb, now())
    on conflict (key) do update set value = app_settings.value || excluded.value, updated_at = now()`.execute(db);
}

export async function syncHubspot(db: DB, opts: { mode: "hourly" | "daily"; source?: HubspotSource; log?: (m: string) => void }): Promise<HubspotSyncReport> {
  const source = opts.source ?? hubspot;
  const log = opts.log ?? (() => {});
  const state = await hubspotSyncState(db);
  const report: HubspotSyncReport = { mode: opts.mode, owners: 0, companies: { read: 0, stored: 0, removed: 0 }, missing: [], warnings: [], failed: [] };
  const run: Run = { db, source, log, state, report };

  await syncOwnerList(run);
  await syncCompanies(run);
  if (opts.mode === "daily") {
    for (const [name, part] of [["deals", syncDeals], ["notes", syncNotes], ["contacts", syncContacts]] as const) {
      try {
        await part(run);
      } catch (e) {
        report.failed.push(`${name}: ${(e as Error).message.slice(0, 300)}`);
        log(`hubspot ${name} failed: ${(e as Error).message.slice(0, 300)}`);
      }
    }
  }
  for (const m of report.warnings) log(`hubspot: ${m}`);
  await remember(db, state, { last: { at: new Date().toISOString(), ...report } });
  return report;
}

type Run = { db: DB; source: HubspotSource; log: (m: string) => void; state: HubspotSyncState; report: HubspotSyncReport };

// ---- the parts ------------------------------------------------------------------------------------

async function syncOwnerList({ db, source, state, report }: Run): Promise<void> {
  const owners = await source.owners();
  const teams: Record<string, string> = {};
  for (const o of owners) {
    for (const t of o.teams) teams[t.id] = t.name;
    // is_ae is worked out from the teams by syncCrmLifecycle().
    const row = { owner_id: o.id, name: o.name, email: o.email, active: o.active, team_ids: o.teams.map((t) => t.id), updated_at: new Date() };
    await db.insertInto("crm_owners").values(row).onConflict((oc) => oc.column("owner_id").doUpdateSet(row)).execute();
  }
  report.owners = owners.length;
  await remember(db, state, { teams });
}

async function syncCompanies(run: Run): Promise<void> {
  const { db, source, state, report, log } = run;
  const properties = await wanted(run, "companies", COMPANY_FIELDS, COMPANY_ROLES.map(customField));
  // Hourly reads the changed ones, but only once a full pass has been made.
  const full = report.mode === "daily" || !state.companies_full_at || !state.companies_at;
  const started = await now(db);
  const before = await count(db, "hs_company");
  for await (const page of source.pages("companies", { properties, ...(full ? {} : { since: from(state.companies_at!) }) })) {
    await store(db, "hs_company", page);
    report.companies.read += page.length;
    if (report.companies.read % 10_000 < page.length) log(`hubspot: ${report.companies.read} companies read`);
  }
  if (full) report.companies.removed = await prune(run, "hs_company", null, started, before, report.companies.read);
  report.companies.stored = await count(db, "hs_company");
  await remember(db, state, { companies_at: started.toISOString(), ...(full && { companies_full_at: started.toISOString() }) });
  log(`hubspot companies: ${report.companies.read} ${full ? "in all" : "changed"}, ${report.companies.stored} stored, ${report.companies.removed} removed`);
}

async function syncDeals(run: Run): Promise<void> {
  const { db, source, state, log } = run;
  const part = (run.report.deals = { read: 0, stored: 0, removed: 0 });
  const properties = await wanted(run, "deals", DEAL_FIELDS, DEAL_ROLES.map(customField));
  await remember(db, state, { pipelines: Object.fromEntries((await source.pipelines("deals")).map((p) => [p.id, p.label])) });
  const started = await now(db);
  const before = await count(db, "hs_deal");
  for await (const page of source.pages("deals", { properties, links: ["companies"] })) {
    await store(db, "hs_deal", page, "deal");
    part.read += page.length;
  }
  part.removed = await prune(run, "hs_deal", "deal", started, before, part.read);
  part.stored = await count(db, "hs_deal");
  await remember(db, state, { deals_full_at: started.toISOString() });
  log(`hubspot deals: ${part.read} in all, ${part.removed} removed`);
}

async function syncNotes(run: Run): Promise<void> {
  const { db, source, state, log } = run;
  const part = (run.report.notes = { read: 0, stored: 0, removed: 0 });
  const picked = callNoteConfig();
  const config = JSON.stringify(picked);
  const started = await now(db);
  const first = !state.notes_at || state.notes_config !== config;
  const since = first ? new Date(started.getTime() - picked.firstSyncDays * 86_400_000) : from(state.notes_at!);
  for await (const page of source.pages("notes", { properties: NOTE_FIELDS, since })) {
    part.read += page.length;
    const calls = page.filter((n) => isCallNote(n.properties.hs_note_body));
    await store(db, "hs_note", await withCompanies(source, "notes", calls), "note");
    // A note edited so that it no longer counts goes; so do the ones that newly set markers leave out.
    part.removed += await drop(db, "hs_note", "note", page.filter((n) => !calls.includes(n)).map((n) => n.id));
  }
  if (first) {
    const stored = await db.selectFrom("hs_note").select(["id", sql<string | null>`properties->>'hs_note_body'`.as("body")]).execute();
    part.removed += await drop(db, "hs_note", "note", stored.filter((n) => !isCallNote(n.body)).map((n) => n.id));
  }
  await remember(db, state, { notes_at: started.toISOString(), notes_config: config, ...(first && { notes_checked_at: started.toISOString() }) });

  if (!first && due(state.notes_checked_at, started)) {
    const at = await now(db);
    const ids = (await db.selectFrom("hs_note").select("id").execute()).map((n) => n.id);
    let read = 0;
    for (const some of chunks(ids, 1000)) {
      const got = await source.read("notes", some, { properties: NOTE_FIELDS, links: ["companies"] });
      read += got.length;
      await store(db, "hs_note", got, "note");
    }
    part.removed += await prune(run, "hs_note", "note", at, ids.length, read);
    await remember(db, state, { notes_checked_at: started.toISOString() });
  }
  part.stored = await count(db, "hs_note");
  log(`hubspot notes: ${part.read} ${first ? `since ${since.toISOString().slice(0, 10)}` : "changed"}, ${part.stored} recorded calls stored, ${part.removed} removed`);
}

async function syncContacts(run: Run): Promise<void> {
  const { db, source, state, report, log } = run;
  const part = (report.contacts = { read: 0, stored: 0, removed: 0 });
  const roles = CONTACT_ROLES.map(customField);
  const properties = await wanted(run, "contacts", CONTACT_FIELDS, [...roles, ...(["score", "flag", "integration"] as const).map((k) => signupField(k).property)]);
  // Searching by a property that the account lacks is an error in HubSpot, so only the ones it has.
  const have = new Set((await source.fields("contacts")).map((f) => f.name));
  const filled = [...new Set([...roles, "hs_linkedin_url"])].filter((p): p is string => !!p && have.has(p));
  const config = JSON.stringify([properties, filled]);
  const started = await now(db);
  const before = await count(db, "hs_contact");
  const full = !state.contacts_at || state.contacts_config !== config || due(state.contacts_checked_at, started);
  const seen = new Set<string>();
  const keep = async (list: HubspotRecord[]) => {
    const fresh = list.filter((c) => !seen.has(c.id));
    for (const c of fresh) seen.add(c.id);
    await store(db, "hs_contact", await withCompanies(source, "contacts", fresh), "contact");
  };
  for (const propertyName of filled) {
    const query: HubspotQuery = { properties, filters: [{ propertyName, operator: "HAS_PROPERTY" }], ...(full ? {} : { since: from(state.contacts_at!) }) };
    for await (const page of source.pages("contacts", query)) await keep(page);
  }

  // Sign-ups: the form's new submissions, then every person who signed up, because the product keeps writing to them.
  const form = signupFormId();
  if (form) {
    const last = (await sql<{ at: Date | null }>`select max(submitted_at) as at from hs_submission where form_id = ${form}`.execute(db)).rows[0]?.at;
    const got = await source.submissions(form, last ? { since: new Date(last.getTime() - 86_400_000) } : {});
    for (const some of chunks(got, 1000)) {
      await sql`insert into hs_submission (id, form_id, email, submitted_at)
        select distinct on (id) id, ${form}, email, at from unnest(${some.map((s) => s.id)}::text[], ${some.map((s) => s.email?.trim().toLowerCase() || null)}::text[],
          ${some.map((s) => new Date(s.at).toISOString())}::timestamptz[]) as t(id, email, at)
        on conflict (id) do nothing`.execute(db);
    }
    const emails = (await sql<{ email: string }>`select distinct email from hs_submission where form_id = ${form} and email is not null`.execute(db)).rows.map((r) => r.email);
    for (const some of chunks(emails, 1000)) await keep(await source.read("contacts", some, { properties, idProperty: "email" }));
    report.submissions = { read: got.length, stored: Number((await sql<{ n: string }>`select count(*) as n from hs_submission where form_id = ${form}`.execute(db)).rows[0].n) };
  }

  part.read = seen.size;
  if (full) part.removed = await prune(run, "hs_contact", "contact", started, before, part.read);
  part.stored = await count(db, "hs_contact");
  await remember(db, state, { contacts_at: started.toISOString(), contacts_config: config, ...(full && { contacts_checked_at: started.toISOString() }) });
  log(`hubspot contacts: ${part.read} ${full ? "in all" : "changed or signed up"}, ${part.stored} stored, ${part.removed} removed`);
}

// ---- helpers --------------------------------------------------------------------------------------

/** The fixed properties, plus the configured custom ones this HubSpot account has. The others are reported as missing. */
async function wanted({ source, report }: Run, object: string, fixed: string[], custom: Array<string | null>): Promise<string[]> {
  const names = [...new Set(custom.filter((n): n is string => !!n && !fixed.includes(n)))];
  if (!names.length) return fixed;
  const have = new Set((await source.fields(object)).map((f) => f.name));
  report.missing.push(...names.filter((n) => !have.has(n)).map((n) => `${object}.${n}`));
  return [...fixed, ...names.filter((n) => have.has(n))];
}

const from = (at: string) => new Date(Date.parse(at) - OVERLAP_MS);
const due = (at: string | undefined, today: Date) => !at || today.getTime() - Date.parse(at) >= WEEK_MS;
const chunks = <T>(a: T[], n: number): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));
const now = async (db: DB) => (await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db)).rows[0].now; // the clock synced_at is set by
const count = async (db: DB, table: Table) => Number((await sql<{ n: string }>`select count(*) as n from ${sql.table(table)}`.execute(db)).rows[0].n);

/** Company ids are asked for only for the records that are kept. */
async function withCompanies(source: HubspotSource, object: string, records: HubspotRecord[]): Promise<HubspotRecord[]> {
  if (!records.length) return records;
  const map = await source.linked(object, "companies", records.map((r) => r.id));
  return records.map((r) => ({ ...r, links: { companies: map.get(r.id) ?? [] } }));
}

/** Properties as stored: filled ones only, without the characters Postgres does not take in JSON. */
function packed(properties: Record<string, string | null>): string {
  const clean = (v: string) => v.replaceAll("\0", "").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
  return JSON.stringify(Object.fromEntries(Object.entries(properties).filter(([, v]) => v !== null && v !== "").map(([k, v]) => [k, clean(String(v))])));
}

/** Writes records, and for `type` replaces their company links with the ones on the records. */
async function store(db: DB, table: Table, records: HubspotRecord[], type?: LinkType): Promise<void> {
  const list = [...new Map(records.map((r) => [r.id, r])).values()];
  if (!list.length) return;
  await db.transaction().execute(async (trx) => {
    await sql`insert into ${sql.table(table)} (id, properties, created_at, updated_at, synced_at)
      select id, p::jsonb, c, u, clock_timestamp() from unnest(${list.map((r) => r.id)}::text[], ${list.map((r) => packed(r.properties))}::text[],
        ${list.map((r) => r.createdAt ?? null)}::timestamptz[], ${list.map((r) => r.updatedAt ?? null)}::timestamptz[]) as t(id, p, c, u)
      on conflict (id) do update set properties = excluded.properties, created_at = excluded.created_at, updated_at = excluded.updated_at, synced_at = excluded.synced_at`.execute(trx);
    if (!type) return;
    await trx.deleteFrom("hs_link").where("from_type", "=", type).where("from_id", "in", list.map((r) => r.id)).execute();
    const links = list.flatMap((r) => [...new Set(r.links?.companies ?? [])].map((company) => ({ from: r.id, company })));
    if (links.length) {
      await sql`insert into hs_link (from_type, from_id, company_id)
        select ${type}, f, c from unnest(${links.map((l) => l.from)}::text[], ${links.map((l) => l.company)}::text[]) as t(f, c) on conflict do nothing`.execute(trx);
    }
  });
}

/** Deletes records by id, with their links → how many there were. */
async function drop(db: DB, table: Table, type: LinkType, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  return db.transaction().execute(async (trx) => {
    const r = await sql`delete from ${sql.table(table)} where id = any(${ids}::text[])`.execute(trx);
    await sql`delete from hs_link where from_type = ${type} and from_id = any(${ids}::text[])`.execute(trx);
    return Number(r.numAffectedRows ?? 0);
  });
}

/** After a full pass: removes what HubSpot no longer gave. Not when the pass gave less than half of what was stored. */
async function prune({ db, report }: Run, table: Table, type: LinkType | null, started: Date, before: number, read: number): Promise<number> {
  if (read * 2 < before) {
    report.warnings.push(`only ${read} of ${before} stored ${table.slice(3)} records came back, so nothing was removed. If they were really deleted, empty the ${table} table and run the sync again.`);
    return 0;
  }
  const r = await sql`delete from ${sql.table(table)} where synced_at < ${started}`.execute(db);
  if (type) await sql`delete from hs_link l where from_type = ${type} and not exists (select 1 from ${sql.table(table)} t where t.id = l.from_id)`.execute(db);
  return Number(r.numAffectedRows ?? 0);
}
