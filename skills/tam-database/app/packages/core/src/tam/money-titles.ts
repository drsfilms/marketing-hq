import { sql, type Kysely } from "kysely";
import type { Person } from "@app/client/steps";
import type { Services } from "../services";
import type { Database } from "../db/types";
import { companyDomains } from "./crm-lifecycle";
import { normalizeDomain } from "./normalize";
import { hf, hubspotReady } from "./hubspot";
import { OutOfMoney, People } from "./people";
import { sameCompany } from "../tools";
import { buyerFunctionWords, buyerTitles, matchBuyerTitle } from "./buyer-titles";

// Job-change signals for the buyer titles ("money titles": the people who own the decision, clients/company.json
// buyer_titles, matched in buyer-titles.ts).
//
// Both read a people database and LinkedIn profiles through people.ts, billed per person found ($0.002) under a small
// monthly allowance each. Two signals:
//
//   sweepMoneyTitles   active TAM accounts, best first, 50 domains a call, only people who started in the last year (the
//                      last two months at an account checked before), so only new hires are paid for. A new hire →
//                      contacts row + money_hire_{name,title,start}. Dated, unlike an imported, undated "new leader" flag.
//   checkChampions     buying-team contacts at OUR CUSTOMERS (HubSpot, with a LinkedIn URL), looked up by profile
//                      monthly. Someone now at a different company → champion_moves; the new company gets
//                      champion_* columns, or is queued for the ICP gate when it isn't in the TAM yet.

type DB = Kysely<Database>;
/** The configured buyer titles the people search asks for (founder-like titles have their own sweep). */
export const SEARCH_TITLES: string[] = buyerTitles().map((b) => b.title);
export const DAY = 86400000;

/** The buyer-title key a job title matches (e.g. "vp_marketing"), or null. */
export function moneyBucket(title: string | null | undefined): string | null {
  return matchBuyerTitle(title)?.key ?? null;
}

/** contacts.role_bucket for a moneyBucket() key: every buyer title is stored as "buyer". */
export const ROLE_BUCKET: Record<string, string> = new Proxy({} as Record<string, string>, { get: (_t, k) => (typeof k === "string" ? "buyer" : undefined) });
const bucketRank = (bucket: string) => buyerTitles().find((b) => b.key === bucket)?.rank ?? 0;

/** A start date comes as YYYY-MM-DD or YYYY-MM; returns YYYY-MM-DD or null. */
export function startDate(raw: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(raw ?? "");
  if (!m || m[2] === "00") return null;
  return `${m[1]}-${m[2]}-${m[3] && m[3] !== "00" ? m[3] : "01"}`;
}

export function normalizeLinkedin(url: string | null | undefined): string | null {
  const m = /linkedin\.com\/in\/([^/?#\s]+)/i.exec(url ?? "");
  return m ? `https://www.linkedin.com/in/${decodeURIComponent(m[1]).toLowerCase()}` : null;
}

export async function setState(db: DB, key: string, value: unknown) {
  const v = JSON.stringify(value);
  await db.insertInto("app_settings").values({ key, value: v }).onConflict((oc) => oc.column("key").doUpdateSet({ value: v, updated_at: new Date() })).execute();
}

// ---- new money-title hires --------------------------------------------------------------------------------

export async function sweepMoneyTitles(db: DB, services: Services, opts: { maxDomains?: number; staleDays?: number; concurrency?: number; log?: (m: string) => void } = {}): Promise<{ domains: number; calls: number; failedCalls: number; people: number; hires: number; accountsWithHire: number; usd: number; stopped?: string }> {
  const log = opts.log ?? (() => {});
  const out: Awaited<ReturnType<typeof sweepMoneyTitles>> = { domains: 0, calls: 0, failedCalls: 0, people: 0, hires: 0, accountsWithHire: 0, usd: 0 };
  if (!SEARCH_TITLES.length) {
    log("money titles: no buyer_titles in clients/company.json, nothing to search");
    return out;
  }
  const rows = await db.selectFrom("accounts").select(["id", "domain", "aliases", "money_titles_checked_at"])
    .where("tam_status", "=", "active").where("hosted_store", "=", false)
    .where((eb) => eb.or([eb("money_titles_checked_at", "is", null), eb("money_titles_checked_at", "<", new Date(Date.now() - (opts.staleDays ?? 30) * DAY))]))
    .orderBy(sql`money_titles_checked_at nulls first`).orderBy(sql`revenue_annual_usd desc nulls last`)
    .limit(opts.maxDomains ?? 5000).execute();
  const batches: (typeof rows)[] = [];
  for (const group of [rows.filter((a) => !a.money_titles_checked_at), rows.filter((a) => a.money_titles_checked_at)]) for (let i = 0; i < group.length; i += 50) batches.push(group.slice(i, i + 50));
  const source = new People(db, services, "new_hires", log);
  let next = 0;
  const worker = async () => {
    while (next < batches.length && !out.stopped) {
      const batch = batches[next++];
      const byDomain = new Map<string, string>();
      for (const a of batch) { byDomain.set(a.domain, String(a.id)); for (const al of a.aliases ?? []) byDomain.set(al, String(a.id)); }
      // At a re-check, whoever started since the last one, and a month more: LinkedIn is updated late.
      const last = batch[0].money_titles_checked_at;
      const months = last ? Math.min(12, Math.ceil((Date.now() - Math.min(...batch.map((a) => new Date(a.money_titles_checked_at!).getTime()))) / (30 * DAY)) + 1) : 12;
      let people: Person[] | null;
      try {
        people = await source.search({ domains: batch.map((a) => a.domain), titles: SEARCH_TITLES, startedWithin: months });
      } catch (e) {
        if (!(e instanceof OutOfMoney)) throw e;
        out.stopped = e.message;
        break;
      }
      out.calls++;
      if (!people) { out.failedCalls++; continue; }
      const gone = new Set((await db.selectFrom("contact_departures").select(["account_id", "linkedin_url"]).where("account_id", "in", batch.map((a) => String(a.id))).execute()).map((d) => `${d.account_id}|${d.linkedin_url}`));
      const best = new Map<string, { name: string; title: string; start: string; rank: number }>();
      for (const p of people) {
        const bucket = moneyBucket(p.title);
        const n = normalizeDomain(p.domain ?? "");
        const accountId = n.ok ? byDomain.get(n.domain) : undefined;
        const li = normalizeLinkedin(p.linkedin);
        if (!bucket || !accountId || !li) continue;
        if (gone.has(`${accountId}|${li}`)) continue; // they left this account (contact_departures); a stale index must not re-add them
        out.people++;
        const start = startDate(p.started);
        await sql`insert into contacts (account_id, full_name, title, role_bucket, linkedin_url, source, employment_start, employment_start_basis)
          values (${accountId}, ${p.name}, ${p.title ?? null}, ${ROLE_BUCKET[bucket]}, ${li}, 'people_search', ${start}, ${start ? "reported_month" : null})
          on conflict (account_id, linkedin_url) where linkedin_url is not null do update set full_name = excluded.full_name, title = excluded.title,
            role_bucket = excluded.role_bucket, employment_start = coalesce(excluded.employment_start, contacts.employment_start),
            employment_start_basis = coalesce(excluded.employment_start_basis, contacts.employment_start_basis), updated_at = now()`.execute(db);
        if (start && Date.now() - Date.parse(`${start}T00:00:00Z`) <= 365 * DAY) {
          out.hires++;
          const cur = best.get(accountId);
          const rank = bucketRank(bucket);
          // Newest start wins; on the same month, the title listed first in buyer_titles wins.
          if (!cur || start > cur.start || (start === cur.start && rank > cur.rank)) best.set(accountId, { name: p.name, title: p.title ?? "", start, rank });
        }
      }
      const ids = batch.map((a) => String(a.id));
      const hire = ids.map((id) => best.get(id) ?? null);
      // Nobody new: an earlier hire stays for the rest of their first year.
      await sql`update accounts a set money_titles_checked_at = now(),
          money_hire_name = case when v.start is not null or a.money_hire_start < now() - interval '1 year' then v.name else a.money_hire_name end,
          money_hire_title = case when v.start is not null or a.money_hire_start < now() - interval '1 year' then v.title else a.money_hire_title end,
          money_hire_start = case when v.start is not null or a.money_hire_start < now() - interval '1 year' then v.start else a.money_hire_start end
        from unnest(${ids}::bigint[], ${hire.map((h) => h?.name ?? null)}::text[], ${hire.map((h) => h?.title ?? null)}::text[], ${hire.map((h) => h?.start ?? null)}::date[]) as v(id, name, title, start)
        where a.id = v.id`.execute(db);
      out.domains += batch.length;
      out.accountsWithHire += best.size;
      if (out.calls % 25 === 0) log(`money titles: ${out.domains}/${rows.length} domains, ${out.people} people, ${out.accountsWithHire} accounts with a hire in the last year`);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 3 }, worker));
  out.usd = source.usd;
  await setState(db, "money_titles_sweep", { at: new Date().toISOString(), ...out });
  log(`money titles: ${out.domains} domains in ${out.calls} calls (${out.failedCalls} failed), ${out.people} buyer-title people, ${out.accountsWithHire} accounts with a hire in the last year, $${out.usd}${out.stopped ? `; stopped: ${out.stopped}` : ""}`);
  return out;
}

// ---- customer champions who moved ------------------------------------------------------------------------

// Prefilter on the job title in SQL; the exact check is moneyBucket() on their new title.
// Built from clients/company.json buyer_titles: plain lowercase words only, and sent as a query parameter.
const buyerTitleRegex = () => buyerFunctionWords().filter((w) => /^[a-z]+$/.test(w)).join("|") || "^$";

export async function checkChampions(db: DB, services: Services, opts: { staleDays?: number; concurrency?: number; log?: (m: string) => void } = {}): Promise<{ contacts: number; checked: number; moved: number; newMoves: number; inTam: number; queued: number; usd: number; stopped?: string }> {
  const log = opts.log ?? (() => {});
  const out: Awaited<ReturnType<typeof checkChampions>> = { contacts: 0, checked: 0, moved: 0, newMoves: 0, inTam: 0, queued: 0, usd: 0 };
  if (!(await hubspotReady(db))) return out;
  type Row = { email: string | null; first: string | null; last: string | null; title: string | null; li: string | null; cid: string; cname: string | null; dom: string | null; web: string | null; extra: string | null };
  const ct = (name: string) => sql.raw(hf(name, "ct"));
  const c = (name: string) => sql.raw(hf(name, "c"));
  const { rows: results } = await sql<Row>`select lower(${ct("email")}) as email, ${ct("firstname")} as first, ${ct("lastname")} as last, ${ct("jobtitle")} as title, ${ct("hs_linkedin_url")} as li,
      c.id as cid, ${c("name")} as cname, ${c("domain")} as dom, ${c("website")} as web, ${c("hs_additional_domains")} as extra
    from hs_contact ct join hs_link l on l.from_type = 'contact' and l.from_id = ct.id join hs_company c on c.id = l.company_id
    where ${c("lifecyclestage")} = 'customer' and ${ct("hs_linkedin_url")} <> '' and lower(${ct("jobtitle")}) ~ ${buyerTitleRegex()}`.execute(db);
  const people = new Map<string, Row & { domains: string[] }>();
  for (const r of results) {
    const li = normalizeLinkedin(r.li);
    if (!li) continue;
    const cur = people.get(li);
    people.set(li, { ...r, domains: [...new Set([...(cur?.domains ?? []), ...companyDomains(r)])] });
  }
  out.contacts = people.size;
  const seen = new Map((await db.selectFrom("champion_moves").select(["linkedin_url", "checked_at", "status"]).execute()).map((r) => [r.linkedin_url, r]));
  const stale = Date.now() - (opts.staleDays ?? 28) * DAY;
  const todo = [...people.entries()].filter(([li]) => !seen.has(li) || new Date(seen.get(li)!.checked_at).getTime() < stale);
  const accounts = new Map((await db.selectFrom("accounts").select(["id", "domain"]).execute()).map((a) => [a.domain, String(a.id)]));
  // Never checked first, then the oldest check, so that a month's allowance gets round everybody.
  todo.sort(([a], [b]) => new Date(seen.get(a)?.checked_at ?? 0).getTime() - new Date(seen.get(b)?.checked_at ?? 0).getTime());
  const source = new People(db, services, "champions", log);
  let next = 0;
  const worker = async () => {
    while (next < todo.length && !out.stopped) {
      const [li, p] = todo[next++];
      try { await checkOne(li, p); } catch (e) { if (e instanceof OutOfMoney) out.stopped = e.message; else log(`champions: ${li} failed: ${(e as Error).message.slice(0, 200)}`); }
    }
  };
  const checkOne = async (li: string, p: Row & { domains: string[] }) => {
    {
      const g = await source.now(li, p.cname);
      if (g === null) return;
      out.checked++;
      const n = normalizeDomain(g?.domain ?? "");
      const sameName = !!g?.company && !!p.cname && sameCompany(g.company, p.cname);
      const moved = !!g && n.ok && !p.domains.some((d) => d === n.domain || d.endsWith(`.${n.domain}`) || n.domain.endsWith(`.${d}`)) && !sameName;
      // A move counts when they still hold a buyer title and started in the last 18 months; other moves are kept
      // as "moved_other" for the record.
      const startDay = startDate(g?.started);
      const start = startDay ? Date.parse(startDay) : null;
      const qualifies = moved && !!moneyBucket(g?.title) && start !== null && Date.now() - start <= 548 * DAY;
      const status = sameName ? "same" : !g || !n.ok ? "unknown" : qualifies ? "moved" : moved ? "moved_other" : "same";
      const prev = seen.get(li);
      const accountId = moved ? accounts.get((n as { domain: string }).domain) ?? null : null;
      const row = {
        linkedin_url: li, full_name: [p.first, p.last].filter(Boolean).join(" ") || g?.name || null, old_title: p.title, old_company_id: p.cid, old_company_name: p.cname,
        old_domain: p.domains[0] ?? null, new_domain: n.ok ? n.domain : null, new_company_name: g?.company ?? null, new_title: g?.title ?? null,
        new_start: startDay, work_email: null,
        account_id: accountId, status, checked_at: new Date(), detected_at: qualifies && prev?.status !== "moved" ? new Date() : undefined,
      };
      await db.insertInto("champion_moves").values({ ...row, detected_at: row.detected_at ?? null }).onConflict((oc) => oc.column("linkedin_url").doUpdateSet({ ...row })).execute();
      if (qualifies) {
        out.moved++;
        if (prev?.status !== "moved") out.newMoves++;
        if (!accountId) {
          // Not in the TAM: the ICP gate decides (prospect-sources.ts, source "champion").
          const r = await sql`insert into prospect_candidates (domain, source, source_ref)
            values (${(n as { domain: string }).domain}, 'champion', ${JSON.stringify({ name: row.full_name, title: row.new_title, from: p.cname })}::jsonb)
            on conflict (domain) do nothing`.execute(db);
          out.queued += Number(r.numAffectedRows ?? 0);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 4 }, worker));

  // Candidates queued by moves that no longer qualify are withdrawn before the gate sees them.
  await sql`delete from prospect_candidates where source = 'champion' and gate_status = 'pending'
    and domain not in (select new_domain from champion_moves where status = 'moved' and new_domain is not null)`.execute(db);
  // Re-link moves to accounts that reached the TAM since, then rewrite the champion_* columns.
  await sql`update champion_moves m set account_id = a.id from accounts a where m.status = 'moved' and a.domain = m.new_domain and m.account_id is distinct from a.id`.execute(db);
  await sql`update accounts set champion_name = null, champion_title = null, champion_from = null, champion_start = null where champion_name is not null`.execute(db);
  const r = await sql`update accounts a set champion_name = m.full_name, champion_title = m.new_title, champion_from = m.old_company_name, champion_start = m.new_start
    from (select distinct on (account_id) * from champion_moves where status = 'moved' and account_id is not null order by account_id, new_start desc nulls last) m
    where a.id = m.account_id`.execute(db);
  out.inTam = Number(r.numAffectedRows ?? 0);
  out.usd = source.usd;
  await setState(db, "champion_check", { at: new Date().toISOString(), ...out });
  log(`champions: ${out.contacts} customer buying-team contacts, ${out.checked} checked, ${out.moved} moved (${out.newMoves} new), ${out.inTam} accounts in the TAM, ${out.queued} queued for the gate, $${out.usd}${out.stopped ? `; stopped: ${out.stopped}` : ""}`);
  return out;
}
