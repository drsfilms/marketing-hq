import { sql, type Kysely } from "kysely";
import type { Services } from "../services";
import type { Database } from "../db/types";
import { maxUsdOf, TOOLS } from "../tools";
import { markParsed, runAdhoc, succeeded } from "./enrichment";
import { standingJob } from "./people";
import { topFilters } from "./priority";
import { where } from "./query";

type DB = Kysely<Database>;

// Work emails for the people on Top accounts: found for those who have none, checked for those whose address came from
// somewhere else (HubSpot, an import). Each is one budgeted call per person or address (runAdhoc: cached 90 days, idempotent,
// kill switch and spend limits apply) under its own monthly allowance. Runs daily after the why-now refresh.
export const VERIFY_MONTHLY_CAP_USD = 5;
export const VERIFY_APPROVAL =
  `Standing approval: verify the emails of contacts on top accounts, about $${TOOLS.verify_email.usd} an address, up to $${VERIFY_MONTHLY_CAP_USD} a month (VERIFY_MONTHLY_CAP_USD in email-verify.ts).`;
export const VERIFY_ADAPTER = "email_verify";
export const FIND_MONTHLY_CAP_USD = 5;
export const FIND_APPROVAL =
  `Standing approval: find the work email of one buyer or founder on each top account, about $${TOOLS.work_email.usd} for each one found, up to $${FIND_MONTHLY_CAP_USD} a month (FIND_MONTHLY_CAP_USD in email-verify.ts).`;
export const FIND_ADAPTER = "email_find";
const VERIFY_USD = TOOLS.verify_email.usd;
const VERIFY_MAX_USD = maxUsdOf("verify_email");
const FRESH_DAYS = 90;

/**
 * contacts.email_status values after a check. "valid" is safe to send; "catch_all" means the domain accepts every
 * address, so the mailbox can't be confirmed (send, but expect some bounces); "invalid" and "disposable" never go into
 * a sequence export; "unknown" = the server didn't answer.
 */
export function mapResult(status: string | null | undefined): string | null {
  switch ((status ?? "").toLowerCase()) {
    case "ok": return "valid";
    case "catch_all": return "catch_all";
    case "invalid": return "invalid";
    case "disposable": return "disposable";
    case "unknown": return "unknown";
    default: return null;
  }
}

/** Contacts with an email on Top accounts (including recently contacted ones) not checked in FRESH_DAYS, best accounts first. */
export async function verifyQueue(db: DB, limit = 5000) {
  const top = db.selectFrom("accounts").select("id").where(where(topFilters({ includeContacted: true })));
  return db
    .selectFrom("contacts as c")
    .innerJoin("accounts as a", "a.id", "c.account_id")
    .select(["c.id", "c.account_id", "c.work_email"])
    .where("c.work_email", "is not", null)
    .where("c.account_id", "in", top as never)
    .where((eb) => eb.or([eb("c.email_verified_at", "is", null), eb("c.email_verified_at", "<", sql<Date>`now() - make_interval(days => ${FRESH_DAYS})`)]))
    .orderBy(sql`a.why_now_score desc nulls last`)
    .orderBy("c.id")
    .limit(limit)
    .execute();
}

export async function verifyTopEmails(db: DB, services: Services, opts: { max?: number; concurrency?: number; dryRun?: boolean; log?: (m: string) => void } = {}) {
  const log = opts.log ?? (() => {});
  // One check per (account, address): the same person can sit in contacts twice, and two workers asking for the same
  // lookup at once made the second one "blocked" (2026-11-16 first run stopped after 12).
  const rows = await verifyQueue(db, opts.max ?? 5000);
  const byKey = new Map<string, { account_id: string; email: string; ids: string[] }>();
  for (const r of rows) {
    const email = r.work_email!.trim().toLowerCase();
    const k = `${r.account_id}|${email}`;
    const e = byKey.get(k);
    if (e) e.ids.push(String(r.id)); else byKey.set(k, { account_id: String(r.account_id), email, ids: [String(r.id)] });
  }
  const queue = [...byKey.values()];
  const report = { queued: queue.length, contacts: rows.length, checked: 0, cached: 0, failed: 0, blocked: 0, billedUsd: 0, byStatus: {} as Record<string, number> };
  if (opts.dryRun || !queue.length) {
    log(`email verify: ${queue.length} to check, ~$${(queue.length * VERIFY_USD).toFixed(2)}${opts.dryRun ? " (dry run)" : ""}`);
    return report;
  }
  const job = await standingJob(db, { adapters: [VERIFY_ADAPTER], monthlyCapUsd: VERIFY_MONTHLY_CAP_USD, approval: VERIFY_APPROVAL, stage: "email_verify", by: "email-verify" }, VERIFY_MAX_USD);
  if (!job) { log(`email verify: monthly cap $${VERIFY_MONTHLY_CAP_USD} reached`); return report; }

  let next = 0;
  let stop = false;
  const worker = async () => {
    while (!stop && next < queue.length) {
      const c = queue[next++];
      const r = await runAdhoc(db, services.tools, job, { accountId: c.account_id, adapter: VERIFY_ADAPTER, toolId: "verify_email", input: { email: c.email }, estUsd: VERIFY_USD, maxUsd: VERIFY_MAX_USD, freshnessDays: FRESH_DAYS }, 120);
      if (r.status === "blocked" || r.status === "failed") {
        // Only a budget block (kill switch, job cap, daily/monthly limit) stops the run; anything else is one address.
        if (r.status === "blocked" && !/already running/.test(r.reason)) { report.blocked++; stop = true; log(`email verify: stopped (${r.reason})`); break; }
        report.failed++;
        continue;
      }
      const ok = r as Extract<typeof r, { status: "fresh" | "cached" }>;
      if (ok.status === "cached") report.cached++; else report.checked++;
      report.billedUsd += ok.billedUsd ?? 0;
      const status = mapResult((ok.result as { status?: string } | null)?.status);
      if (status) {
        await db.updateTable("contacts").set({ email_status: status, email_verified_at: new Date(), updated_at: new Date() }).where("id", "in", c.ids).execute();
        report.byStatus[status] = (report.byStatus[status] ?? 0) + 1;
      }
      await markParsed(db, ok.runId, { answered: status ? ["email_status"] : [], observations: 0, notes: status ? [] : ["unrecognised verifier result"] });
      if ((report.checked + report.cached) % 200 === 0) log(`email verify: ${report.checked + report.cached}/${queue.length}`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 8, 16)) }, worker));
  await db.updateTable("enrichment_jobs").set({ status: "done", finished_at: new Date(), report: JSON.stringify(report) }).where("id", "=", job).execute();
  report.billedUsd = Math.round(report.billedUsd * 10000) / 10000;
  const value = JSON.stringify({ at: new Date().toISOString(), ...report });
  await db.insertInto("app_settings").values({ key: "email_verify_last_run", value }).onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: new Date() })).execute();
  log(`email verify: ${JSON.stringify(report)}`);
  return report;
}

/** The best person without an email on each Top account where nobody has a usable one yet: buyers first, then founders. */
export async function findQueue(db: DB, limit = 200) {
  const top = db.selectFrom("accounts").select("id").where(where(topFilters({ includeContacted: true })));
  return db
    .selectFrom("contacts as c")
    .innerJoin("accounts as a", "a.id", "c.account_id")
    .select(["c.id", "c.account_id", "c.full_name", "c.linkedin_url", "a.domain"])
    .distinctOn(["a.why_now_score", "c.account_id"])
    .where("c.work_email", "is", null).where("c.full_name", "is not", null).where("c.role_bucket", "in", ["buyer", "founder"])
    .where("c.account_id", "in", top as never)
    .where(sql<boolean>`not exists (select 1 from contacts x where x.account_id = c.account_id and x.work_email is not null and coalesce(x.email_status, '') not in ('invalid', 'disposable'))`)
    .where(sql<boolean>`not exists (select 1 from provider_runs r where r.account_id = c.account_id and r.adapter = ${FIND_ADAPTER} and r.input->>'name' = c.full_name and r.created_at > now() - make_interval(days => ${FRESH_DAYS}))`)
    .orderBy(sql`a.why_now_score desc nulls last`).orderBy("c.account_id").orderBy(sql`(c.role_bucket = 'buyer') desc`).orderBy(sql`c.employment_start desc nulls last`).orderBy("c.id")
    .limit(limit)
    .execute();
}

export async function findTopEmails(db: DB, services: Services, opts: { max?: number; dryRun?: boolean; log?: (m: string) => void } = {}) {
  const log = opts.log ?? (() => {});
  const queue = await findQueue(db, opts.max ?? 200);
  const report = { queued: queue.length, asked: 0, found: 0, failed: 0, billedUsd: 0, stopped: null as string | null };
  if (opts.dryRun || !queue.length) {
    log(`email find: ${queue.length} to look for, at most $${(queue.length * TOOLS.work_email.usd).toFixed(2)}${opts.dryRun ? " (dry run)" : ""}`);
    return report;
  }
  const job = await standingJob(db, { adapters: [FIND_ADAPTER], monthlyCapUsd: FIND_MONTHLY_CAP_USD, approval: FIND_APPROVAL, stage: "email_verify", by: "email-find" }, maxUsdOf("work_email"));
  if (!job) report.stopped = `monthly cap $${FIND_MONTHLY_CAP_USD} reached`;
  for (const c of job ? queue : []) {
    const r = await runAdhoc(db, services.tools, job!, { accountId: String(c.account_id), adapter: FIND_ADAPTER, toolId: "work_email", input: { name: c.full_name, domain: c.domain, ...(c.linkedin_url ? { linkedin: c.linkedin_url } : {}) }, estUsd: TOOLS.work_email.usd, maxUsd: maxUsdOf("work_email"), freshnessDays: FRESH_DAYS }, 120);
    if (r.status === "blocked") { report.stopped = r.reason; break; }
    if (!succeeded(r)) { report.failed++; continue; }
    report.asked++;
    report.billedUsd = Math.round((report.billedUsd + (r.billedUsd ?? 0)) * 10000) / 10000;
    const hit = r.result as { email?: string; status?: string } | null;
    if (hit?.email) {
      const status = mapResult(hit.status);
      await db.updateTable("contacts").set({ work_email: hit.email, email_status: status, ...(status ? { email_verified_at: new Date() } : {}), updated_at: new Date() }).where("id", "=", c.id).execute();
      report.found++;
    }
    await markParsed(db, r.runId, { answered: hit?.email ? ["work_email"] : [], observations: 0, notes: [] });
  }
  log(`email find: ${JSON.stringify(report)}`);
  return report;
}
