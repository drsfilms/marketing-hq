// HubSpot's own API, read-only and free: contacts, companies, deals, notes, owners, pipelines and form submissions.
//
// HUBSPOT_TOKEN is a service key of the user's HubSpot account, or the token of an older private app. Give it only the read
// scopes the app needs. Nothing in this file writes to HubSpot.
import { CallError, http, timing } from "./index.js";

const API = "https://api.hubapi.com";
const V = "2026-09"; // HubSpot supports a dated version for 18 months

/** True when the app has been given a HubSpot token. */
export const connected = () => Boolean(process.env.HUBSPOT_TOKEN?.trim());

// The smallest HubSpot plan allows 100 requests in 10 seconds, and every plan 5 searches a second. The rest is left for
// the account's other apps. 429 answers are retried by http().
const GAP = { any: 125, search: 250 };
const next = { any: 0, search: 0 };
async function turn(kind) {
  const now = Date.now(), at = Math.max(now, next.any, kind === "search" ? next.search : 0);
  next.any = at + GAP.any;
  if (kind === "search") next.search = at + GAP.search;
  if (at > now && timing.second) await new Promise((r) => setTimeout(r, at - now));
}

async function api(path, body, kind = "any") {
  const key = process.env.HUBSPOT_TOKEN?.trim();
  if (!key) throw new CallError("HubSpot is not connected: set the HUBSPOT_TOKEN secret", { fatal: true, code: "NOT_CONNECTED" });
  await turn(kind);
  return http(API + path, {
    method: body ? "POST" : "GET", body, key, who: "HubSpot",
    hints: { 401: ". Check the HUBSPOT_TOKEN secret.", 403: ". The HubSpot key lacks a scope for this: add it under Settings, Integrations, Service Keys." },
  });
}

const query = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== "" && v !== false).map(([k, v]) => [k, String(v)]));
const chunks = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));
const ms = (v) => { const t = v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(v); if (Number.isNaN(t)) throw new CallError(`not a date: ${v}`); return t; };
const record = (r) => ({ id: String(r.id), properties: r.properties || {}, createdAt: r.createdAt, updatedAt: r.updatedAt, archived: Boolean(r.archived) });

const known = new Map();
/**
 * The properties an object has in this account, custom ones included → [{ name, label, type, options }]. Kept for ten
 * minutes. HubSpot silently leaves out a property that does not exist, so look here before relying on a custom one.
 */
export async function fields(object) {
  const id = `${process.env.HUBSPOT_TOKEN} ${object}`, hit = known.get(id);
  if (hit && hit.until > Date.now()) return hit.list;
  const list = ((await api(`/crm/properties/${V}/${object}`)).results || []).filter((p) => !p.archived)
    .map((p) => ({ name: p.name, label: p.label, type: p.type, options: (p.options || []).map((o) => ({ value: o.value, label: o.label })) }));
  known.set(id, { list, until: Date.now() + 600_000 });
  return list;
}

/** Which records of type `to` hang on these → Map(id → [ids]). An id without any is not in the map. */
export async function linked(from, to, ids) {
  const out = new Map();
  let ask = [...new Set(ids.map(String))].map((id) => ({ id }));
  while (ask.length) {
    const more = [];
    for (const inputs of chunks(ask, 1000)) {
      const r = await api(`/crm/associations/${V}/${from}/${to}/batch/read`, { inputs });
      for (const x of r.results || []) {
        const id = String(x.from.id);
        out.set(id, [...new Set([...(out.get(id) || []), ...(x.to || []).map((t) => String(t.toObjectId))])]);
        if (x.paging?.next?.after) more.push({ id, after: x.paging.next.after });
      }
    }
    ask = more;
  }
  for (const [id, to] of out) if (!to.length) out.delete(id);
  return out;
}

async function addLinks(object, records, links) {
  for (const r of records) r.links = {};
  for (const to of links) {
    const map = records.length ? await linked(object, to, records.map((r) => r.id)) : new Map();
    for (const r of records) r.links[to] = map.get(r.id) || [];
  }
  return records;
}

/**
 * Every record of an object, page by page: `for await (const page of pages("companies", { properties: ["domain"] }))`.
 *
 * object      "companies", "contacts", "deals", "notes", "calls", "meetings", …
 * properties  the property names to read; HubSpot gives a handful of its own when this is left out
 * links       object types whose ids to add: ["companies"] → record.links.companies = ["123"]
 * since       only records changed since then (a Date, ms or ISO text). HubSpot's search index is some minutes behind:
 *             start a little before the last run
 * filters     [{ propertyName, operator, value }] in HubSpot's own words, all of which must hold; at most 4
 *
 * With `since` or `filters` it searches, else it lists, which is faster for a whole account. Archived records are left out.
 */
export async function* pages(object, { properties = [], links = [], since, filters = [] } = {}) {
  if (since === undefined && !filters.length) {
    for (let after = ""; after !== undefined;) {
      const r = await api(`/crm/objects/${V}/${object}?${query({ limit: 100, after, properties: properties.join(",") })}`);
      const got = (r.results || []).map(record);
      if (got.length) yield links.length ? await addLinks(object, got, links) : got;
      after = r.paging?.next?.after;
    }
    return;
  }
  if (filters.length > 4) throw new CallError("HubSpot takes at most 4 filters here");
  const changed = object === "contacts" ? "lastmodifieddate" : "hs_lastmodifieddate";
  // One search shows 10,000 records at most, so each page asks for the ids after the last one instead of using a cursor.
  for (let last = "0", got; !got || got.length === 200;) {
    const all = [...filters, ...(since === undefined ? [] : [{ propertyName: changed, operator: "GTE", value: String(ms(since)) }]), { propertyName: "hs_object_id", operator: "GT", value: last }];
    const r = await api(`/crm/objects/${V}/${object}/search`, {
      filterGroups: [{ filters: all }], sorts: [{ propertyName: "hs_object_id", direction: "ASCENDING" }], limit: 200, ...(properties.length && { properties }),
    }, "search");
    got = (r.results || []).map(record);
    if (!got.length) return;
    if (got.at(-1).id === last) throw new CallError("HubSpot's search gave the same page twice");
    last = got.at(-1).id;
    yield links.length ? await addLinks(object, got, links) : got;
  }
}

/** The same as pages(), as one list of at most `limit` records. */
export async function records(object, { limit = Infinity, ...options } = {}) {
  const out = [];
  for await (const page of pages(object, options)) {
    out.push(...page);
    if (out.length >= limit) return out.slice(0, limit);
  }
  return out;
}

/** Records by their ids, or by another unique property: read("contacts", ["a@b.com"], { idProperty: "email" }). Unknown ones are left out. */
export async function read(object, ids, { properties = [], idProperty, links = [] } = {}) {
  const out = [];
  for (const some of chunks([...new Set(ids.map(String))], 100)) {
    const r = await api(`/crm/objects/${V}/${object}/batch/read`, { inputs: some.map((id) => ({ id })), properties, propertiesWithHistory: [], ...(idProperty && { idProperty }) });
    out.push(...(r.results || []).map(record));
  }
  return links.length ? addLinks(object, out, links) : out;
}

const CONTACT = ["email", "firstname", "lastname", "jobtitle", "phone", "company", "country", "lifecyclestage", "hubspot_owner_id", "createdate", "hs_analytics_source", "hs_google_click_id", "hs_facebook_click_id"];
const DEAL = ["dealname", "amount", "deal_currency_code", "pipeline", "dealstage", "createdate", "closedate", "hs_is_closed_won", "hs_is_closed_lost", "hubspot_owner_id"];

/** Contacts with the usual properties, those in `properties` besides. The options are those of records(). */
export const contacts = ({ properties = [], ...options } = {}) => records("contacts", { ...options, properties: [...new Set([...CONTACT, ...properties])] });

/**
 * Deals with the usual properties and the ids of their contacts and companies in `links`, plus `won` and `lost`.
 * `won: true` asks for won deals only, and with `closedSince` only for those closed since then.
 */
export async function deals({ properties = [], links = ["contacts", "companies"], filters = [], won, closedSince, ...options } = {}) {
  const only = [...filters, ...(won ? [{ propertyName: "hs_is_closed_won", operator: "EQ", value: "true" }] : []),
    ...(closedSince === undefined ? [] : [{ propertyName: "closedate", operator: "GTE", value: String(ms(closedSince)) }])];
  const list = await records("deals", { ...options, links, filters: only, properties: [...new Set([...DEAL, ...properties])] });
  return list.map((d) => ({ ...d, won: d.properties.hs_is_closed_won === "true", lost: d.properties.hs_is_closed_lost === "true" }));
}

/** The people records are assigned to, former ones included → [{ id, name, email, active, teams: [{ id, name }] }] */
export async function owners() {
  const out = new Map();
  for (const archived of [false, true]) {
    for (let after = ""; after !== undefined;) {
      const r = await api(`/crm/owners/${V}?${query({ limit: 100, after, archived })}`);
      for (const o of r.results || []) {
        if (out.has(String(o.id))) continue;
        out.set(String(o.id), {
          id: String(o.id), name: [o.firstName, o.lastName].filter(Boolean).join(" ") || null, email: o.email || null,
          active: !(o.archived ?? archived), teams: (o.teams || []).map((t) => ({ id: String(t.id), name: t.name })),
        });
      }
      after = r.paging?.next?.after;
    }
  }
  return [...out.values()];
}

/** → [{ id, label, stages: [{ id, label, probability }] }], in HubSpot's order. Probability 1 is won and 0 is lost. */
export async function pipelines(object = "deals") {
  const order = (a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0);
  return ((await api(`/crm/pipelines/${V}/${object}`)).results || []).filter((p) => !p.archived).sort(order).map((p) => ({
    id: String(p.id), label: p.label,
    stages: (p.stages || []).filter((s) => !s.archived).sort(order).map((s) => ({ id: String(s.id), label: s.label, probability: s.metadata?.probability === undefined ? null : Number(s.metadata.probability) })),
  }));
}

/** Submissions of one HubSpot form, newest first → [{ id, at, email, page, values: { field: value } }]. `at` is in ms. */
export async function submissions(form, { since, limit = Infinity } = {}) {
  const out = [], from = since === undefined ? -Infinity : ms(since);
  for (let after = ""; after !== undefined;) {
    const r = await api(`/form-integrations/v1/submissions/forms/${encodeURIComponent(form)}?${query({ limit: 50, after })}`);
    for (const s of r.results || []) {
      if (s.submittedAt < from || out.length >= limit) return out;
      const values = {};
      for (const { name, value } of s.values || []) values[name] = name in values ? `${values[name]};${value}` : value;
      out.push({ id: s.conversionId, at: s.submittedAt, email: values.email?.trim().toLowerCase() || null, page: s.pageUrl || null, values });
    }
    after = r.paging?.next?.after;
  }
  return out;
}
