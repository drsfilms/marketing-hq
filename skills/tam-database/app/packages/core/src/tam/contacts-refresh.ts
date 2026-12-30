import { sql, type Kysely } from "kysely";
import type { Services } from "../services";
import type { Database } from "../db/types";
import type { Person } from "@app/client/steps";
import { DAY, moneyBucket, normalizeLinkedin, ROLE_BUCKET, SEARCH_TITLES, setState, startDate } from "./money-titles";
import { OutOfMoney, People } from "./people";
import { normalizeDomain } from "./normalize";

// Monthly contact hygiene + founder coverage:
//   remove contacts who are no longer at their account and replace them with fresh ones  -> refreshContacts
//   founder / owner contacts for $2-10M ecom accounts (at that size the founder usually makes the buying decision) -> sweepFounders
// Both go through people.ts: searches over a few companies at a time plus single-person lookups by LinkedIn URL, billed
// per person ($0.002) under a small monthly allowance each. The accounts with the best why-now score come first.

type DB = Kysely<Database>;

export const FOUNDER_TITLES = ["Founder", "Co-Founder", "Cofounder", "Owner", "CEO", "Chief Executive Officer", "President", "Managing Director"];
const REV_MIN = 2e6;
const REV_MAX = 10e6;
const MAX_FOUNDERS = 2;

// ---- founder titles -----------------------------------------------------------------------------------------

const FOUNDER_RE = /\b(founder|co-?founder|owner|co-?owner|ceo|chief executive( officer)?|president|managing director)\b/i;
// Tight on purpose: deputies, advisers, "of the board", former holders and function-specific "owner" titles are out.
// Franchise / store / restaurant owners are not ecom-brand founders either.
const NOT_FOUNDER = /\b(vice[- ]?president|vp|svp|evp|avp|assistant|associate|deputy|office of|to the|chief of staff|board|advis[eo]r|former|ex-?|past|intern|student|product owner|account owner|process owner|business process owner|data owner|franchise|franchisee|store owner|restaurant owner|home ?owner|pet owner|vice[- ]chair)\b|\bex-/i;

export function founderBucket(title: string | null | undefined): "founder" | null {
  const t = (title ?? "").trim();
  if (!t || NOT_FOUNDER.test(t) || !FOUNDER_RE.test(t)) return null;
  return "founder";
}

/** Higher = better pick: founder / co-founder, then CEO / owner, then president / managing director. */
export function founderRank(title: string | null | undefined): number {
  const t = title ?? "";
  if (/\b(co-?)?founder\b/i.test(t)) return 3;
  if (/\b(ceo|chief executive|(co-?)?owner)\b/i.test(t)) return 2;
  return 1;
}

// ---- departure decision -------------------------------------------------------------------------------------

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Pure. Given the person's CURRENT employer (single-person lookup), is the contact still at this account?
 * left = clearly a different company (domain unrelated to every account domain AND employer name doesn't match);
 * still_here = domain or name matches; unknown = no result / no employer info / name-only disagreement.
 */
export function decideDeparture(
  _contact: { title?: string | null; linkedin_url?: string | null },
  result: Partial<Person> | null | undefined,
  accountDomains: string[],
  accountName: string | null,
): "left" | "still_here" | "unknown" {
  if (!result) return "unknown";
  const n = normalizeDomain(result.domain ?? "");
  const employer = squash(result.company ?? "");
  const acct = squash(accountName ?? "");
  const sameName = acct.length >= 3 && employer.length >= 3 && (employer.includes(acct.slice(0, 8)) || (employer.length >= 4 && acct.includes(employer.slice(0, 8))));
  const doms = accountDomains.map((d) => d.toLowerCase()).filter(Boolean);
  if (n.ok) {
    const dm = n.domain;
    if (doms.some((d) => d === dm || d.endsWith(`.${dm}`) || dm.endsWith(`.${d}`))) return "still_here";
    return sameName ? "still_here" : "left";
  }
  if (sameName) return "still_here";
  return "unknown";
}

// ---- helpers --------------------------------------------------------------------------------------------------

const chunk = <T>(a: T[], n: number): T[][] => { const o: T[][] = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };

function limiter(max: number) {
  let active = 0;
  const q: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => q.push(r));
    active++;
    try { return await fn(); } finally { active--; q.shift()?.(); }
  };
}

type Acct = { id: string; domain: string; aliases: string[] | null; name: string | null; tam_segment: string | null; revenue_annual_usd: string | null };

function domainMap(batch: Acct[]) {
  const byDomain = new Map<string, string>();
  for (const a of batch) { byDomain.set(a.domain, String(a.id)); for (const al of a.aliases ?? []) byDomain.set(al, String(a.id)); }
  return byDomain;
}

const accountOf = (p: Person, byDomain: Map<string, string>) => {
  const n = normalizeDomain(p.domain ?? "");
  return n.ok ? byDomain.get(n.domain) : undefined;
};

const inFounderBand = (a: Acct) => {
  const r = Number(a.revenue_annual_usd);
  return a.tam_segment === "ecommerce" && Number.isFinite(r) && r >= REV_MIN && r <= REV_MAX;
};

/** Up to `slots` founders per account, best title first. `skip` = account|linkedin keys to ignore (departed / already held). */
function pickFounders(people: Person[], byDomain: Map<string, string>, eligible: Set<string>, slots: Map<string, number>, skip: Set<string>) {
  const per = new Map<string, { p: Person; li: string; rank: number }[]>();
  for (const p of people) {
    const li = normalizeLinkedin(p.linkedin);
    const accountId = accountOf(p, byDomain);
    if (!li || !accountId || !eligible.has(accountId) || skip.has(`${accountId}|${li}`)) continue;
    if (moneyBucket(p.title) || founderBucket(p.title) !== "founder") continue;
    const l = per.get(accountId) ?? [];
    if (!l.some((x) => x.li === li)) l.push({ p, li, rank: founderRank(p.title) });
    per.set(accountId, l);
  }
  const out: { accountId: string; p: Person; li: string }[] = [];
  for (const [accountId, l] of per) {
    l.sort((a, b) => b.rank - a.rank);
    for (const x of l.slice(0, Math.max(0, slots.get(accountId) ?? MAX_FOUNDERS))) out.push({ accountId, p: x.p, li: x.li });
  }
  return out;
}

/** Upsert one found person as a contact. Returns true when a NEW row was inserted. */
async function upsertPerson(db: DB, accountId: string, p: Person, li: string, roleBucket: string, overwriteRole: boolean): Promise<boolean> {
  const start = startDate(p.started);
  const r = await sql<{ inserted: boolean }>`insert into contacts (account_id, full_name, title, role_bucket, linkedin_url, source, employment_start, employment_start_basis, checked_at)
    values (${accountId}, ${p.name}, ${p.title ?? null}, ${roleBucket}, ${li}, 'people_search', ${start}, ${start ? "reported_month" : null}, now())
    on conflict (account_id, linkedin_url) where linkedin_url is not null do update set full_name = excluded.full_name, title = excluded.title,
      role_bucket = ${overwriteRole ? sql`case when contacts.role_bucket = 'signup' then contacts.role_bucket else excluded.role_bucket end` : sql`contacts.role_bucket`}, -- a free sign-up stays first in line (signups.ts)
      employment_start = coalesce(excluded.employment_start, contacts.employment_start), employment_start_basis = coalesce(excluded.employment_start_basis, contacts.employment_start_basis),
      checked_at = now(), updated_at = now()
    returning (xmax = 0) as inserted`.execute(db);
  return !!r.rows[0]?.inserted;
}

async function departedKeys(db: DB, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db.selectFrom("contact_departures").select(["account_id", "linkedin_url"]).where("account_id", "in", ids).execute();
  return new Set(rows.map((d) => `${d.account_id}|${d.linkedin_url}`));
}

// ---- monthly contact refresh ------------------------------------------------------------------------------

export type RefreshReport = { accounts: number; searches: number; lookups: number; confirmed: number; left: number; unknown: number; added: number; founderAdded: number; usd: number; stopped?: string; ms: number };

export async function refreshContacts(
  db: DB, services: Services,
  opts: { maxAccounts?: number; staleDays?: number; lookupCap?: number; concurrency?: number; dryRun?: boolean; log?: (m: string) => void } = {},
): Promise<RefreshReport> {
  const t0 = Date.now();
  const log = opts.log ?? (() => {});
  const out: RefreshReport = { accounts: 0, searches: 0, lookups: 0, confirmed: 0, left: 0, unknown: 0, added: 0, founderAdded: 0, usd: 0, ms: 0 };
  const source = new People(db, services, "contacts", log);
  const dry = !!opts.dryRun;
  const lookupCap = opts.lookupCap ?? 100;
  const rows = (await db.selectFrom("accounts").select(["id", "domain", "aliases", "name", "tam_segment", "revenue_annual_usd"])
    .where("tam_status", "=", "active")
    .where((eb) => eb.exists(eb.selectFrom("contacts").select("contacts.id").whereRef("contacts.account_id", "=", "accounts.id")))
    .where((eb) => eb.or([eb("contacts_checked_at", "is", null), eb("contacts_checked_at", "<", new Date(Date.now() - (opts.staleDays ?? 90) * DAY))]))
    .orderBy(sql`contacts_checked_at nulls first`).orderBy(sql`why_now_score desc nulls last`)
    .limit(opts.maxAccounts ?? 100).execute()) as Acct[];
  let batches = chunk(rows, 10); // ~10 people a company fit in one search
  if (dry) batches = batches.slice(0, 1);
  const lookupSlot = limiter(8);
  let next = 0;
  let capHit = false;

  const processBatch = async (batch: Acct[]) => {
    const byDomain = domainMap(batch);
    const ids = batch.map((a) => String(a.id));
    const people = await source.search({ domains: batch.map((a) => a.domain), titles: [...SEARCH_TITLES, ...FOUNDER_TITLES] });
    out.searches++;
    if (!people) { log(`contacts refresh: search failed for a batch of ${batch.length}, will retry next run`); return; }

    const found = new Map<string, Person>();
    for (const p of people) {
      const li = normalizeLinkedin(p.linkedin);
      const accountId = accountOf(p, byDomain);
      if (li && accountId) found.set(`${accountId}|${li}`, p);
    }
    const contacts = ids.length ? await db.selectFrom("contacts").select(["id", "account_id", "full_name", "title", "linkedin_url", "work_email"]).where("account_id", "in", ids).execute() : [];
    const acctById = new Map(batch.map((a) => [String(a.id), a]));
    const incomplete = new Set<string>();
    const confirm: { id: string; title: string | null }[] = [];
    const gone: { c: (typeof contacts)[number]; g: Person }[] = [];
    const goneKeys = await departedKeys(db, ids);

    await Promise.all(contacts.map(async (c) => {
      const li = normalizeLinkedin(c.linkedin_url);
      if (!li) return; // no LinkedIn URL: leave untouched
      const key = `${c.account_id}|${li}`;
      const hit = found.get(key);
      if (hit) { confirm.push({ id: String(c.id), title: hit.title ?? null }); out.confirmed++; return; }
      if (out.lookups >= lookupCap) { incomplete.add(String(c.account_id)); capHit = true; return; }
      out.lookups++;
      const a = acctById.get(String(c.account_id))!;
      const res = await lookupSlot(() => source.now(li, a.name));
      if (res === null) { incomplete.add(String(c.account_id)); out.unknown++; return; }
      const verdict = decideDeparture(c, res, [a.domain, ...(a.aliases ?? [])], a.name);
      if (verdict === "left") gone.push({ c, g: res! });
      else if (verdict === "still_here") { confirm.push({ id: String(c.id), title: res?.title ?? null }); out.confirmed++; }
      else out.unknown++;
    }));

    // Fresh people from the same search: money titles everywhere, founders at $2-10M ecom.
    const adds: { accountId: string; p: Person; li: string; bucket: string }[] = [];
    const held = new Set(contacts.map((c) => `${c.account_id}|${normalizeLinkedin(c.linkedin_url)}`));
    for (const g of gone) goneKeys.add(`${g.c.account_id}|${normalizeLinkedin(g.c.linkedin_url)}`);
    for (const p of people) {
      const bucket = moneyBucket(p.title);
      const li = normalizeLinkedin(p.linkedin);
      const accountId = accountOf(p, byDomain);
      if (!bucket || !li || !accountId || goneKeys.has(`${accountId}|${li}`)) continue;
      if (!adds.some((x) => x.accountId === accountId && x.li === li)) adds.push({ accountId, p, li, bucket: ROLE_BUCKET[bucket] });
    }
    const eligible = new Set(batch.filter(inFounderBand).map((a) => String(a.id)));
    const existingFounders = new Map<string, number>();
    if (eligible.size) {
      for (const r of await db.selectFrom("contacts").select(["account_id"]).where("account_id", "in", [...eligible]).where("role_bucket", "=", "founder").execute()) {
        existingFounders.set(String(r.account_id), (existingFounders.get(String(r.account_id)) ?? 0) + 1);
      }
    }
    const slots = new Map([...eligible].map((id) => [id, MAX_FOUNDERS - (existingFounders.get(id) ?? 0)]));
    const founders = pickFounders(people, byDomain, eligible, slots, new Set([...goneKeys, ...held]));

    if (dry) {
      const newMoney = adds.filter((x) => !held.has(`${x.accountId}|${x.li}`));
      out.added += newMoney.length;
      out.founderAdded += founders.length;
      out.left += gone.length;
      log(`dry run: ${batch.length} accounts, ${contacts.length} contacts; would confirm ${out.confirmed}, remove ${gone.length}, add ${newMoney.length} money-title + ${founders.length} founders`);
      for (const g of gone.slice(0, 15)) log(`  would remove: ${g.c.full_name} (${g.c.title}) at ${acctById.get(String(g.c.account_id))?.domain} -> now ${g.g.title} at ${g.g.company} (${g.g.domain})`);
      for (const x of newMoney.slice(0, 10)) log(`  would add: ${x.p.name} (${x.p.title}) at ${acctById.get(x.accountId)?.domain}`);
      for (const x of founders.slice(0, 10)) log(`  would add founder: ${x.p.name} (${x.p.title}) at ${acctById.get(x.accountId)?.domain}`);
      out.accounts += batch.length - incomplete.size;
      return;
    }

    for (const g of gone) {
      const li = normalizeLinkedin(g.c.linkedin_url)!;
      const n = normalizeDomain(g.g.domain ?? "");
      await db.insertInto("contact_departures").values({
        account_id: String(g.c.account_id), full_name: g.c.full_name, title: g.c.title, work_email: g.c.work_email, linkedin_url: li,
        new_employer: g.g.company ?? null, new_domain: n.ok ? n.domain : null, new_title: g.g.title ?? null,
      }).onConflict((oc) => oc.columns(["account_id", "linkedin_url"]).doNothing()).execute();
      await db.deleteFrom("contacts").where("id", "=", String(g.c.id)).execute();
      await db.updateTable("accounts").set({ money_hire_name: null, money_hire_title: null, money_hire_start: null }).where("id", "=", String(g.c.account_id)).where("money_hire_name", "=", g.c.full_name).execute();
      out.left++;
    }
    if (confirm.length) {
      await sql`update contacts c set checked_at = now(), title = coalesce(v.title, c.title)
        from unnest(${confirm.map((x) => x.id)}::bigint[], ${confirm.map((x) => x.title)}::text[]) as v(id, title)
        where c.id = v.id`.execute(db);
    }
    for (const x of adds) {
      if (await upsertPerson(db, x.accountId, x.p, x.li, x.bucket, true)) out.added++;
    }
    for (const x of founders) {
      if (await upsertPerson(db, x.accountId, x.p, x.li, "founder", false)) out.founderAdded++;
    }
    const done = ids.filter((id) => !incomplete.has(id));
    if (done.length) await sql`update accounts set contacts_checked_at = now() where id = any(${done}::bigint[])`.execute(db);
    out.accounts += done.length;
    log(`contacts refresh: ${out.accounts}/${rows.length} accounts, ${out.confirmed} confirmed, ${out.left} left, ${out.added} added, ${out.founderAdded} founders, ${out.lookups} lookups`);
  };

  const worker = async () => {
    while (next < batches.length && !out.stopped) {
      const batch = batches[next++]; // each account sits in exactly one batch, so workers never overlap
      try { await processBatch(batch); } catch (e) { if (e instanceof OutOfMoney) out.stopped = e.message; else log(`contacts refresh: batch failed: ${(e as Error).message.slice(0, 200)}`); }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 3 }, worker));
  out.ms = Date.now() - t0;
  out.usd = source.usd;
  if (capHit) log(`contacts refresh: lookup cap ${lookupCap} reached; unchecked accounts retry next run`);
  log(`contacts refresh${dry ? " (dry run)" : ""}: ${JSON.stringify(out)}`);
  if (!dry) await setState(db, "contacts_refresh_last_run", { at: new Date().toISOString(), ...out });
  return out;
}

// ---- founder sweep ----------------------------------------------------------------------------------------------

export type FounderReport = { domains: number; calls: number; failedCalls: number; founders: number; accountsWithFounder: number; usd: number; stopped?: string; ms: number };

export async function sweepFounders(
  db: DB, services: Services,
  opts: { maxDomains?: number; staleDays?: number; concurrency?: number; dryRun?: boolean; log?: (m: string) => void } = {},
): Promise<FounderReport> {
  const t0 = Date.now();
  const log = opts.log ?? (() => {});
  const out: FounderReport = { domains: 0, calls: 0, failedCalls: 0, founders: 0, accountsWithFounder: 0, usd: 0, ms: 0 };
  const source = new People(db, services, "founders", log);
  const dry = !!opts.dryRun;
  const rows = (await db.selectFrom("accounts").select(["id", "domain", "aliases", "name", "tam_segment", "revenue_annual_usd"])
    .where("tam_status", "=", "active").where("tam_segment", "=", "ecommerce").where("hosted_store", "=", false)
    .where(sql`revenue_annual_usd`, ">=", REV_MIN).where(sql`revenue_annual_usd`, "<=", REV_MAX)
    .where((eb) => eb.or([eb("founders_checked_at", "is", null), eb("founders_checked_at", "<", new Date(Date.now() - (opts.staleDays ?? 180) * DAY))]))
    .orderBy(sql`founders_checked_at nulls first`).orderBy(sql`revenue_annual_usd desc nulls last`)
    .limit(opts.maxDomains ?? 500).execute()) as Acct[];
  let batches = chunk(rows, 25);
  if (dry) batches = batches.slice(0, 1);
  let next = 0;
  const worker = async () => {
    while (next < batches.length && !out.stopped) {
      const batch = batches[next++];
      try {
        const byDomain = domainMap(batch);
        const ids = batch.map((a) => String(a.id));
        const people = await source.search({ domains: batch.map((a) => a.domain), titles: FOUNDER_TITLES });
        out.calls++;
        if (!people) { out.failedCalls++; continue; }
        const skip = await departedKeys(db, ids);
        const have = await db.selectFrom("contacts").select(["account_id", "linkedin_url", "role_bucket"]).where("account_id", "in", ids).execute();
        const slots = new Map(ids.map((id) => [id, MAX_FOUNDERS] as [string, number]));
        for (const c of have) {
          if (c.role_bucket === "founder") slots.set(String(c.account_id), (slots.get(String(c.account_id)) ?? MAX_FOUNDERS) - 1);
          if (c.linkedin_url) skip.add(`${c.account_id}|${c.linkedin_url}`);
        }
        const picks = pickFounders(people, byDomain, new Set(ids), slots, skip);
        if (dry) {
          out.founders += picks.length;
          out.accountsWithFounder += new Set(picks.map((x) => x.accountId)).size;
          out.domains += batch.length;
          log(`dry run: ${batch.length} accounts, ${people.length} people returned, would add ${picks.length} founders at ${new Set(picks.map((x) => x.accountId)).size} accounts`);
          for (const x of picks.slice(0, 15)) log(`  ${x.p.name} - ${x.p.title} @ ${x.p.domain}`);
          continue;
        }
        const withF = new Set<string>();
        for (const x of picks) if (await upsertPerson(db, x.accountId, x.p, x.li, "founder", false)) { out.founders++; withF.add(x.accountId); }
        out.accountsWithFounder += withF.size;
        await sql`update accounts set founders_checked_at = now() where id = any(${ids}::bigint[])`.execute(db);
        out.domains += batch.length;
        if (out.calls % 25 === 0) log(`founders: ${out.domains}/${rows.length} domains, ${out.founders} added`);
      } catch (e) { if (e instanceof OutOfMoney) out.stopped = e.message; else log(`founders: batch failed: ${(e as Error).message.slice(0, 200)}`); }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 3 }, worker));
  out.ms = Date.now() - t0;
  out.usd = source.usd;
  log(`founders${dry ? " (dry run)" : ""}: ${JSON.stringify(out)}`);
  if (!dry) await setState(db, "founders_sweep_last_run", { at: new Date().toISOString(), ...out });
  return out;
}
