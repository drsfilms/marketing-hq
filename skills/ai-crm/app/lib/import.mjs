// Move in from the CRM a team uses today, from the files it exports (CSV or JSON: companies, people, deals). Nothing
// here is written for one vendor: a model reads four sample rows and says which column is which. A dry run shows that
// map and the counts, and writes nothing. The records come in with source "import", and the run can be undone.
import { createHash } from "node:crypto";
import * as db from "./db.mjs";
import { chatJson, FAST } from "./tools.mjs";
import { companyForDomain, personForEmail, setField, step } from "./records.mjs";
import { privacyRules } from "./privacy.mjs";
import { low, clip, fail, domainOf, emailsIn, FREE_MAIL } from "./util.mjs";

export const KINDS = ["companies", "people", "deals"];
const MAX_ROWS = 20000;

// ---------- the files ----------
/** CSV → rows as objects. Finds out whether , ; or tab is used; quotes, line breaks in quotes and a BOM are fine. */
export function parseCsv(input) {
  const s = String(input).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const head = s.split("\n", 1)[0].replace(/"[^"]*"/g, "");
  const sep = [",", ";", "\t"].map((c) => [head.split(c).length, c]).sort((a, b) => b[0] - a[0])[0][1];
  const rows = [[]];
  let cell = "", quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) { if (c !== '"') cell += c; else if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (c === '"' && !cell) quoted = true;
    else if (c === sep) { rows.at(-1).push(cell); cell = ""; }
    else if (c === "\n") { rows.at(-1).push(cell); cell = ""; rows.push([]); }
    else cell += c;
  }
  rows.at(-1).push(cell);
  const cols = (rows.shift() || []).map((c, i) => c.trim() || `column ${i + 1}`);
  const seen = {}, names = cols.map((c) => ((seen[c] = (seen[c] || 0) + 1) > 1 ? `${c} (${seen[c]})` : c)); // two columns with one name stay two
  return rows.filter((r) => r.some((c) => c.trim())).map((r) => Object.fromEntries(names.map((c, i) => [c, (r[i] ?? "").trim()])));
}
export function parseRows(input) {
  const s = String(input).replace(/^\uFEFF/, "").trim();
  if (!/^[[{]/.test(s)) return parseCsv(input);
  let d;
  try { d = JSON.parse(s); } catch { throw fail(400, "This file is not CSV and not valid JSON."); }
  const list = Array.isArray(d) ? d : Object.values(d).find((v) => Array.isArray(v) && v.some((x) => x && typeof x === "object"));
  return (list || []).filter((x) => x && typeof x === "object" && !Array.isArray(x));
}
// What is in this file? The name says it most of the time, else the columns do.
export function guessKind(name, rows) {
  const by = (s) => (/deal|opportunit|pipeline/i.test(s) ? "deals" : /contact|people|person|lead/i.test(s) ? "people" : /compan|account|organi[sz]ation/i.test(s) ? "companies" : null);
  const cols = Object.keys(rows[0] || {}).join("|");
  return by(name) || (/stage|amount|deal/i.test(cols) ? "deals" : /e-?mail/i.test(cols) ? "people" : /domain|website/i.test(cols) ? "companies" : null);
}
export async function saveFile({ kind, name = "file.csv", text }) {
  name = clip(String(name), 120);
  if (kind && !KINDS.includes(kind)) throw fail(400, "kind = companies, people or deals");
  const rows = parseRows(text || "");
  if (!rows.length || (rows.length && Object.keys(rows[0]).length < 2)) throw fail(400, `No rows were found in ${name}. Export it as CSV with a line of column names, or as JSON.`);
  if (rows.length > MAX_ROWS) throw fail(400, `${name} has ${rows.length} rows; one file can hold ${MAX_ROWS}. Split it, and import the parts one after the other.`);
  kind ||= guessKind(name, rows);
  if (!kind) throw fail(400, `Is ${name} a list of companies, people or deals? Pick it in the list and add the file again.`);
  await db.run(`INSERT INTO import_files (kind, name, rows, n, at) VALUES (?, ?, ?::jsonb, ?, now()) ON CONFLICT (kind) DO UPDATE SET name = EXCLUDED.name, rows = EXCLUDED.rows, n = EXCLUDED.n, at = now()`, kind, name, JSON.stringify(rows).replaceAll("\\u0000", ""), rows.length);
  return { kind, name, rows: rows.length };
}
export const listFiles = () => db.all(`SELECT kind, name, n, at FROM import_files ORDER BY kind`);
export async function clearFiles() { await db.run(`DELETE FROM import_files`); await db.run(`DELETE FROM settings WHERE key = 'import_maps'`); return { ok: true }; }

// Where rows come from. Another source (the API of one CRM) needs the same four functions and nothing else:
// kinds() → what it has · name(kind) · rows(kind, limit) → plain objects · done(), after a real import.
const SOURCES = {
  file: {
    kinds: async () => (await listFiles()).map((f) => f.kind),
    name: async (kind) => (await db.one(`SELECT name FROM import_files WHERE kind = ?`, kind))?.name,
    rows: async (kind, limit) => ((await db.one(`SELECT rows FROM import_files WHERE kind = ?`, kind))?.rows || []).slice(0, limit),
    done: () => db.run(`DELETE FROM import_files`),
  },
};

// ---------- values ----------
// A column name can have dots in it, so the whole path is tried as a name first.
const get = (o, path) => { if (!path) return undefined; if (o && Object.hasOwn(o, path)) return o[path]; let v = o; for (const k of String(path).split(".")) { if (v == null) return undefined; v = v[/^\d+$/.test(k) ? Number(k) : k]; } return v; };
// CRMs wrap values: a list of versions, an object with the value inside. Take the first plain value.
const SCALAR_KEYS = ["value", "option", "status", "currency_value", "amount", "date", "title", "name", "full_name", "email_address", "email", "domain", "target_record_id", "record_id", "id", "locality", "city", "region", "country_code"];
export const scalar = (v, depth = 0) => {
  if (v == null || depth > 5) return null;
  if (Array.isArray(v)) return v.length ? scalar(v[0], depth + 1) : null;
  if (typeof v === "object") { for (const k of SCALAR_KEYS) { const x = scalar(v[k], depth + 1); if (x != null) return x; } return null; }
  return String(v).trim() || null;
};
// The records with the most data in them make the best samples for the field map.
const fullest = (rows, n) => rows.map((r) => [JSON.stringify(r).length, r]).sort((a, b) => b[0] - a[0]).slice(0, n).map((x) => x[1]);
const cleanDomain = (v) => low(v || "").replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#:\s;,]/)[0] || null;
/** "$48,000", "1.200,50 €", "1200.5" → a number */
export const money = (v) => {
  let s = String(v ?? "").replace(/[^\d.,]/g, "");
  if (/,\d{1,2}$/.test(s) || /^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  return Number(s.replace(/,/g, "")) || null;
};
/** Reads the dates of one column. 31/12/2024 anywhere in it means that the day comes first in all of it. */
export const dates = (values) => {
  const slash = /^(\d{1,2})[/.](\d{1,2})[/.](\d{2,4})\b(.*)$/, dayFirst = values.some((v) => Number(slash.exec(v || "")?.[1]) > 12);
  return (v) => {
    if (v == null || v === "") return null;
    const m = slash.exec(v);
    if (m) { const [d, mo] = dayFirst ? [m[1], m[2]] : [m[2], m[1]]; v = `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`; }
    const d = /^\d{10,13}$/.test(v) ? new Date(Number(v) * (v.length <= 10 ? 1000 : 1)) : new Date(v);
    return Number.isNaN(+d) ? null : d;
  };
};
const past = (d) => (d && +d <= Date.now() + 864e5 ? d : null);
const ids = (v) => String(v || "").split(/[;,]/).map((x) => x.trim()).filter(Boolean); // "12;34": more than one link

// ---------- the field map ----------
const WANT = {
  companies: { id: "", name: "", domain: "web site or domain", industry: "", size: "number of employees", location: "" },
  people: { id: "", name: "full name", first_name: "", last_name: "", email: "", title: "job title", phone: "", linkedin: "", company_id: "id of this person's company", company_name: "", company_domain: "" },
  deals: { id: "", name: "", amount: "", stage: "", close_date: "expected or real close date", created_at: "when the deal was made", closed_at: "when it was won or lost", company_id: "id of the deal's company", company_name: "", company_domain: "", person_id: "id of the deal's main person", person_email: "", person_name: "" },
};
async function fieldMap(kind, rows, stages, run_id) {
  const { data, usd } = await chatJson({ model: FAST, tag: "import", system: `Here are sample ${kind} records exported from a CRM. For each field we want, give the name of the column that holds it, exactly as written. In nested records give the dot path to the value in ONE record (array items by number, e.g. "values.name.0.value"). When a column is there but empty in every sample, still name it. Use "" when no column fits; never invent one.
Fields: ${JSON.stringify(WANT[kind])}
JSON: {"paths":{"<field>":"<column>"}${kind === "deals" ? `,"stages":{"<each stage value seen in the samples>":"one of: ${stages.map((s) => s.name).join(", ")}"}` : ""}}`,
    prompt: fullest(rows, 4).map((r) => clip(JSON.stringify(r), 3500)).join("\n---\n") });
  await db.spend({ run_id, what: "import: field map", usd });
  return { paths: Object.fromEntries(Object.entries(data.paths || {}).filter(([k, v]) => k in WANT[kind] && v && typeof v === "string")), stages: data.stages && typeof data.stages === "object" ? data.stages : {} };
}
async function soloCompany(person, run_id, from) {
  const id = await db.insert("companies", { name: person.name, domain: null, data: { solo: true }, created_run: run_id });
  await setField("people", person.id, "company_id", id, { by: "import", run_id, proof: `Imported from ${from}: a deal on this person, who has a personal email` });
  return id;
}
async function namedCompany(name, run_id, from) { // an account that is known by its name only
  const had = await db.one(`SELECT id FROM companies WHERE LOWER(name) = LOWER(?) ORDER BY id LIMIT 1`, name);
  if (had) return had.id;
  const id = await db.insert("companies", { name: clip(name, 120), domain: null, created_run: run_id });
  await db.insert("field_history", { tbl: "companies", rec_id: id, field: "name", old: "null", new: JSON.stringify(clip(name, 120)), by: "import", by_kind: "import", proof: `Imported from ${from}: a deal names this company, with no website`, run_id });
  return id;
}
// Stage names the field map did not see (it reads 4 samples). One small call maps the rest.
async function mapStages(values, stages, run_id) {
  const { data, usd } = await chatJson({ model: FAST, tag: "import_stages", system: `Map each deal stage of another CRM to the nearest of ours: ${stages.map((s) => s.name).join(", ")}. A closed and won stage (a paying customer) goes to Won, a closed and lost stage to Lost.
JSON: {"stages":{"<their stage>":"<ours>"}}`, prompt: values.slice(0, 100).map((v) => clip(v, 80)).join("\n") });
  await db.spend({ run_id, what: "import: field map", usd });
  return data.stages || {};
}
const keep = (key, value) => db.run(`INSERT INTO settings (key, value) VALUES (?, ?::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, key, JSON.stringify(value));
const saved = async (key) => (await db.one(`SELECT value FROM settings WHERE key = ?`, key))?.value || null;
const columns = (rows) => createHash("sha256").update([...new Set(rows.slice(0, 200).flatMap(Object.keys))].sort().join("\n")).digest("hex").slice(0, 16);

export async function importCrm({ source = "file", dry = true, limit = MAX_ROWS, run_id = null, note = () => {} }) {
  const from = SOURCES[source], has = await from.kinds();
  if (!has.length) throw fail(400, "Add the files of your old CRM first (Settings → Move in from another CRM).");
  const stages = await db.all(`SELECT * FROM stages ORDER BY pos`);
  const out = { maps: {}, counts: {}, samples: {}, written: { companies: 0, people: 0, deals: 0 }, skipped: {}, warnings: [], dry };
  const skip = (why) => { out.skipped[why] = (out.skipped[why] || 0) + 1; };
  // Kept for each set of columns, so the import after a dry run costs no model call.
  const maps = (await saved("import_maps")) || {};
  // Their record id, name or email → our company id / person. In a dry run a company is only true ("there would be one").
  const co = { id: new Map(), name: new Map() }, who = { id: new Map(), email: new Map(), name: new Map() };
  const companyOf = async (r, pick) => {
    for (const x of ids(pick(r, "company_id"))) if (co.id.has(x)) return co.id.get(x);
    const name = low(pick(r, "company_name")), domain = cleanDomain(pick(r, "company_domain"));
    if (co.name.has(name)) return co.name.get(name);
    if (domain?.includes(".") && !FREE_MAIL.has(domain) && !hidden(`x@${domain}`)) return dry || (await companyForDomain(domain, { run_id, name: pick(r, "company_name") || undefined })).id;
    return (name && (await db.one(`SELECT id FROM companies WHERE LOWER(name) = ? ORDER BY id LIMIT 1`, name))?.id) || null;
  };
  const personOf = (r, pick) => {
    for (const x of ids(pick(r, "person_id"))) if (who.id.has(x)) return who.id.get(x);
    for (const e of emailsIn(pick(r, "person_email"))) if (who.email.has(e)) return who.email.get(e);
    return who.name.get(low(pick(r, "person_name"))) || null;
  };
  // The Never read list holds for an import too: these rows are not stored and not counted.
  const hidden = await privacyRules();
  const secret = new Set(); // ids and names of the companies on it: their deals stay out too
  const isSecret = (r, pick) => ids(pick(r, "company_id")).some((x) => secret.has(x)) || secret.has(low(pick(r, "company_name"))) || (pick(r, "company_domain") && hidden(`x@${cleanDomain(pick(r, "company_domain"))}`)) || emailsIn(pick(r, "person_email")).some(hidden);
  let whole = true;
  for (const kind of ["companies", "people", "deals"]) {
    if (!has.includes(kind)) continue;
    note(`reading ${kind}`);
    const rows = await from.rows(kind, limit), file = await from.name(kind);
    if (limit < MAX_ROWS && rows.length === limit) whole = false;
    out.counts[kind] = rows.length;
    if (!rows.length) continue;
    const sig = columns(rows);
    const map = maps[kind]?.sig === sig ? maps[kind].map : await fieldMap(kind, rows, stages, run_id);
    out.maps[kind] = map;
    const P = map.paths;
    const pick = (r, f) => scalar(get(r, P[f]));
    const must = { companies: ["domain", "website"], people: ["email", "email address"], deals: ["name", "deal name"] }[kind];
    if (!P[must[0]]) out.warnings.push(`No column with the ${must[1]} was found in ${file}, so its rows cannot come in.`);
    let n = 0;
    out.samples[kind] = fullest(rows, 3).map((r) => Object.fromEntries(Object.keys(P).filter((f) => P[f]).map((f) => [f, pick(r, f)])));
    if (kind === "deals") {
      const seen = [...new Set(rows.map((r) => pick(r, "stage")).filter(Boolean))];
      const unknown = seen.filter((v) => !stages.some((st) => low(st.name) === low(map.stages[v])));
      if (unknown.length) map.stages = { ...map.stages, ...(await mapStages(unknown, stages, run_id)) };
      out.stage_map = Object.fromEntries(seen.map((v) => [v, (stages.find((st) => low(st.name) === low(map.stages[v])) || stages[0]).name]));
    }
    maps[kind] = { sig, map };
    await keep("import_maps", maps);
    const date = kind === "deals" ? dates(rows.flatMap((r) => ["close_date", "created_at", "closed_at"].map((f) => pick(r, f)))) : null;
    for (const r of rows) {
      if (++n % 200 === 0) note(`${kind}: ${n} of ${rows.length}`);
      const rid = pick(r, "id");
      if (kind === "companies") {
        const domain = cleanDomain(pick(r, "domain"));
        if (!domain?.includes(".") || FREE_MAIL.has(domain)) { skip("companies with no website"); continue; }
        if (hidden(`x@${domain}`)) { skip("companies on the Never read list"); for (const x of [rid, low(pick(r, "name"))]) if (x) secret.add(x); continue; }
        out.written.companies++;
        const ours = dry ? true : await companyForDomain(domain, { run_id, name: pick(r, "name") });
        if (!dry) for (const f of ["industry", "size", "location"]) if (pick(r, f) && !ours[f]) await setField("companies", ours.id, f, clip(pick(r, f), 120), { by: "import", run_id, proof: `Imported from ${file}` });
        if (rid) co.id.set(rid, dry || ours.id);
        if (pick(r, "name")) co.name.set(low(pick(r, "name")), dry || ours.id);
      } else if (kind === "people") {
        const email = emailsIn(pick(r, "email"))[0];
        if (!email) { skip("people with no email"); continue; }
        if (hidden(email) || (await db.one(`SELECT 1 AS x FROM people WHERE is_private AND (email = ? OR emails @> ?::jsonb)`, email, JSON.stringify([email])))) { skip("people on the Never read list"); continue; }
        const linked = await companyOf(r, pick), called = pick(r, "company_name");
        const name = pick(r, "name") || [pick(r, "first_name"), pick(r, "last_name")].filter(Boolean).join(" ");
        const known = (x) => { if (rid) who.id.set(rid, x); who.email.set(email, x); if (name) who.name.set(low(name), who.name.has(low(name)) ? null : x); }; // two people with one name: the name says nothing
        out.written.people++;
        // The file knows how this company is written, and the deals name it the same way.
        if (!linked && called && !FREE_MAIL.has(domainOf(email))) co.name.set(low(called), dry || (await companyForDomain(domainOf(email), { run_id, name: called })).id);
        if (dry) { known({ company_id: linked || !FREE_MAIL.has(domainOf(email)) }); continue; }
        let p;
        try { p = await personForEmail(email, { name, run_id }); }
        catch (e) { if (!e.private) throw e; out.written.people--; skip("people on the Never read list"); continue; }
        for (const f of ["title", "phone", "linkedin"]) if (pick(r, f) && !p[f]) await setField("people", p.id, f, clip(pick(r, f), 200), { by: "import", run_id, proof: `Imported from ${file}` });
        // The old CRM's own link between a person and a company is a fact; the company guessed from the email
        // domain is not. The link wins, unless a person set or locked the field here (setField checks that).
        if (linked && p.company_id !== linked) {
          const guessed = p.company_id;
          const moved = await setField("people", p.id, "company_id", linked, { by: "import", run_id, proof: `Imported from ${file}: linked to this company there` });
          if (moved.changed) {
            p.company_id = linked;
            // A company this run made only from the email domain, with nothing left on it, is taken away again.
            if (guessed && ![...co.id.values(), ...co.name.values()].includes(guessed)) await db.run(`DELETE FROM companies c WHERE c.id = ? AND c.created_run = ? AND NOT EXISTS (SELECT 1 FROM people p WHERE p.company_id = c.id)
              AND NOT EXISTS (SELECT 1 FROM deals d WHERE d.company_id = c.id) AND NOT EXISTS (SELECT 1 FROM activities a WHERE a.company_id = c.id)`, guessed, run_id);
          }
        }
        known({ id: p.id, name: name || p.name || email, company_id: p.company_id || null });
      } else {
        const name = pick(r, "name");
        if (!name) { skip("deals with no name"); continue; }
        if (isSecret(r, pick)) { skip("deals of companies or people on the Never read list"); continue; }
        // A deal hangs on a company. When the old CRM links it to a person only, the person's company is used.
        // A person with a personal email has no company: the deal is the proof that they are an account, so
        // they get an account of one person (a company with no website).
        const called = pick(r, "company_name"), person = personOf(r, pick);
        let company = await companyOf(r, pick);
        if (!company && !person && !called) { skip(pick(r, "company_id") || pick(r, "person_id") ? "deals whose company or person is not in the files" : "deals with no company and no person"); continue; }
        if (!company && !person?.company_id) out.solo = (out.solo || 0) + 1;
        if (dry) { out.written.deals++; continue; }
        // A company with no website comes in by its name, and only when a deal hangs on it.
        if (!company) company = person?.company_id || (called ? await namedCompany(called, run_id, file) : (person.company_id = await soloCompany(person, run_id, file)));
        if (await db.one(`SELECT 1 AS x FROM deals WHERE company_id = ? AND LOWER(name) = LOWER(?)`, company, name)) { skip("deals that are here already"); continue; }
        const stageName = map.stages[pick(r, "stage")] || "New";
        const st = stages.find((x) => low(x.name) === low(stageName)) || stages[0];
        const amount = money(pick(r, "amount"));
        // The deal keeps its real dates. A closed deal closed when the old CRM says it did (its close time, else its
        // close date when that is in the past). No date there: the close time stays unknown. It is never "now":
        // years of old wins must not count as this month's wins.
        const closeDate = date(pick(r, "close_date"));
        const created = past(date(pick(r, "created_at")));
        const closed = st.kind === "open" ? null : past(date(pick(r, "closed_at"))) || past(closeDate);
        const id = await db.insert("deals", { company_id: company, name: clip(name, 120), stage_id: st.id, status: st.kind, amount, source: "import", created_run: run_id, closed_at: closed,
          ...(closeDate ? { close_date: closeDate.toISOString().slice(0, 10) } : {}), ...(created ? { created_at: created } : {}) });
        await db.insert("field_history", { tbl: "deals", rec_id: id, field: "stage_id", old: "null", new: JSON.stringify(st.id), by: "import", by_kind: "import", proof: `Imported from ${file}: stage "${pick(r, "stage") || ""}"`, run_id });
        if ((await db.byId("companies", company))?.status === "lead") await setField("companies", company, "status", st.kind === "won" ? "customer" : "open", { by: "import", run_id, proof: `Imported from ${file}: the deal "${clip(name, 80)}" (${st.name})` });
        out.written.deals++;
      }
    }
  }
  // A dry run writes nothing: its counts say what an import of the same rows would bring in.
  if (dry) { out.would = out.written; out.written = { companies: 0, people: 0, deals: 0 }; }
  const some = (n) => { const all = KINDS.filter((k) => k in out.counts).map((k) => `${n[k]} ${n[k] === 1 ? { companies: "company", people: "person", deals: "deal" }[k] : k}`); return all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : all[0]; };
  const made = "companies" in out.counts ? "" : " Their companies are made from the names and the email addresses.";
  const left = Object.entries(out.skipped).map(([why, n]) => `${n} ${why}`).join("; "), warn = out.warnings.length ? ` ${out.warnings.join(" ")}` : "";
  // The rows are in the CRM now, so the copy of the files goes.
  if (!dry && whole) await from.done();
  out.summary = dry
    ? `Dry run on ${some(out.counts)}: an import would bring in ${some(out.would)}${out.solo ? ` (${out.solo} on a company or person with no website)` : ""}.${made}${left ? ` Left out: ${left}.` : ""}${warn} Nothing was written.`
    : `Imported ${some(out.written)}.${left ? ` Left out: ${left}.` : ""}${warn}`;
  if (run_id) await step(run_id, out.summary);
  await keep("last_import", { at: new Date(), ...out });
  return out;
}
export const lastImport = () => saved("last_import");
