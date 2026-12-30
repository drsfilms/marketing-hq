import { maxUsdOf, PEOPLE_PER_SEARCH, TOOLS } from "../tools";
import type { Person } from "@app/client/steps";
import { sql, type Kysely } from "kysely";
import type { Services } from "../services";
import type { Database } from "../db/types";
import { approveJob, markParsed, runAdhoc, succeeded } from "./enrichment";

// The people lookups of the scheduled sweeps (new hires, founders, contact refresh, champions). They are billed per
// person found, so each sweep has its own small monthly allowance. All of it also counts against the kill switch and
// the team's daily and monthly limits, and a sweep that runs out simply goes on next month where it stopped.

type DB = Kysely<Database>;

/** USD a month. */
export const PEOPLE_CAPS = { new_hires: 4, founders: 2, contacts: 3, champions: 1 };
export type Sweep = keyof typeof PEOPLE_CAPS;

export interface Allowance { adapters: string[]; monthlyCapUsd: number; approval: string; stage: string; by: string }

/** One approved job for this run, capped at what is left of a monthly allowance; null when less than `leastUsd` is. */
export async function standingJob(db: DB, a: Allowance, leastUsd: number): Promise<string | null> {
  const spent = await db
    .selectFrom("provider_runs")
    .select(sql<string>`coalesce(sum(case when billing_settled then coalesce(billed_usd, 0) else max_usd end), 0)`.as("c"))
    .where("adapter", "in", a.adapters)
    .where("created_at", ">=", sql<Date>`date_trunc('month', now())`)
    .executeTakeFirstOrThrow();
  const left = Math.round((a.monthlyCapUsd - Number(spent.c)) * 10000) / 10000;
  if (left < leastUsd) return null;
  const job = await db
    .insertInto("enrichment_jobs")
    .values({ stage: a.stage, account_ids: [], groups: [], plan: JSON.stringify({ perAccount: [], byAdapter: {}, excluded: [] }), est_usd: 0, max_usd: left, created_by: a.by })
    .returning("id")
    .executeTakeFirstOrThrow();
  await approveJob(db, job.id, { capUsd: left, by: a.by, approvalText: `${a.approval} Remaining this month: $${left}.` });
  return job.id;
}

/** Why a sweep may not go on: the money for it is used up or switched off. */
export class OutOfMoney extends Error {
  name = "OutOfMoney";
}

export class People {
  private job: Promise<string | null> | undefined;
  usd = 0;
  constructor(private db: DB, private services: Services, private sweep: Sweep, private log: (m: string) => void = () => {}) {}

  /** People with these titles at these companies now, at most 100. null: the source failed, try again next time. */
  async search(input: { domains: string[]; titles: string[]; startedWithin?: number; limit?: number }): Promise<Person[] | null> {
    const limit = Math.min(input.limit ?? PEOPLE_PER_SEARCH, PEOPLE_PER_SEARCH);
    const out = await this.call("find_people", { ...input, limit }, TOOLS.find_people.usd * limit, maxUsdOf("find_people", limit));
    return out && ((out.people as Person[] | undefined) ?? []);
  }

  /** Where one person works now. undefined: LinkedIn does not know them; null: the source failed. */
  async now(linkedin: string, employer: string | null): Promise<Person | undefined | null> {
    const out = await this.call("person_now", { linkedin, employer }, TOOLS.person_now.usd, maxUsdOf("person_now"));
    return out && ((out.person as Person | null | undefined) ?? undefined);
  }

  private async call(tool: "find_people" | "person_now", input: Record<string, unknown>, estUsd: number, maxUsd: number): Promise<Record<string, unknown> | null> {
    const adapter = `people_${this.sweep}`;
    const cap = PEOPLE_CAPS[this.sweep];
    this.job ??= standingJob(this.db, { adapters: [adapter], monthlyCapUsd: cap, stage: "people", by: adapter, approval: `Standing approval: people lookups for ${this.sweep.replace("_", " ")}, up to $${cap} a month (PEOPLE_CAPS in people.ts).` }, maxUsd);
    const job = await this.job;
    if (!job) throw new OutOfMoney(`the $${cap} a month for ${this.sweep.replace("_", " ")} is used up`);
    const r = await runAdhoc(this.db, this.services.tools, job, { accountId: null, adapter, toolId: tool, input, estUsd, maxUsd, freshnessDays: 14 }, 180);
    if (!succeeded(r)) {
      if (r.status === "blocked" && !/already running/.test(r.reason)) throw new OutOfMoney(r.reason);
      this.log(`people lookup failed: ${r.reason.slice(0, 200)}`);
      return null;
    }
    if (r.status === "fresh") {
      this.usd = Math.round((this.usd + (r.billedUsd ?? 0)) * 10000) / 10000;
      await markParsed(this.db, r.runId, { answered: [], observations: 0, notes: [] });
    }
    return (r.result as Record<string, unknown> | null) ?? {};
  }
}
