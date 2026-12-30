import { Budget } from "@app/client";
import { sql } from "kysely";
import { coreEnv } from "../config";
import { getDb } from "../db/index";

// Every check of the inbox and every playbook test is one row in outbound_runs: its steps, its result, what it cost, and
// why it failed. A check runs in the job of app.json or in the server (Check now). Both write here.

export interface RunEvent {
  stage: string;
  detail: string;
}

export interface Run {
  id: number;
  budget: Budget;
  emit: (stage: string, detail: string) => Promise<void>;
}

const HEARTBEAT = 30_000;
const LOST_AFTER_MIN = 5;

const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Another check is still working. */
export class CheckRunning extends Error {}

/** What the model may still cost: the daily limit less the last 24 hours. */
export async function left(): Promise<number> {
  const { usd } = await getDb().selectFrom("outbound_runs").select(sql<number>`coalesce(sum(usd), 0)::float8`.as("usd"))
    .where("created_at", ">", sql<Date>`now() - interval '24 hours'`).executeTakeFirstOrThrow();
  return Math.max(0, coreEnv().DAILY_LIMIT_USD - usd);
}

/** Runs `work` as a row of outbound_runs. The row holds what `work` returns; an error is saved and thrown on. */
export async function withRun<T>(what: { kind: "check" | "test"; label: string; limitUsd: number; onStart?: (id: number) => void }, work: (run: Run) => Promise<T>): Promise<T> {
  const db = getDb();
  const row = await db.insertInto("outbound_runs").values({ kind: what.kind, label: what.label }).onConflict((oc) => oc.doNothing()).returning("id").executeTakeFirst();
  if (!row) throw new CheckRunning("A check is running already. Look again in a minute.");
  const { id } = row;
  what.onStart?.(id);
  const budget = new Budget(what.limitUsd);
  const save = (set: { status?: string; error?: string; result?: ReturnType<typeof json>; events?: ReturnType<typeof json> } = {}) =>
    db.updateTable("outbound_runs").set({ ...set, usd: budget.usd, updated_at: new Date() }).where("id", "=", id).execute();
  const events: RunEvent[] = [];
  const emit = async (stage: string, detail: string): Promise<void> => {
    console.log(`${what.kind} ${id} ${stage}: ${detail}`);
    events.push({ stage, detail: detail.slice(0, 2000) });
    await save({ events: json(events) });
  };
  const beat = setInterval(() => void save().catch(() => {}), HEARTBEAT);
  try {
    const result = await work({ id, budget, emit });
    await save({ status: "done", result: json(result ?? null) });
    return result;
  } catch (error) {
    await save({ status: "error", error: messageOf(error).slice(0, 2000) });
    throw error;
  } finally {
    clearInterval(beat);
  }
}

// The page and the API are separate bundles of one process, so the count lives on globalThis.
const shared = globalThis as unknown as { __outboundWorking?: Set<Promise<unknown>> };
const working = () => (shared.__outboundWorking ??= new Set());

/** Keeps `/api/busy` true until the work is over, so the container is not stopped under it. */
export function inBackground(work: Promise<unknown>): void {
  const done: Promise<unknown> = work.catch((error) => console.error(messageOf(error))).finally(() => working().delete(done));
  working().add(done);
}
export const busy = (): boolean => working().size > 0;
/** For tests. */
export const settled = async (): Promise<void> => { while (working().size) await Promise.all(working()); };

/** Starts `work` in the background and returns as soon as its row exists. `start` is given the function that says so. */
export function startRun(start: (onStart: (id: number) => void) => Promise<unknown>): Promise<number> {
  return new Promise((resolve, reject) => inBackground(start(resolve).then(
    () => reject(new Error("There was nothing to do.")), // no effect once the row exists
    (error) => { reject(error); throw error; },
  )));
}

/** Rows whose process is gone (a deploy, a crash) end as errors. The next check picks their mail up again. */
export async function recoverRuns(): Promise<void> {
  await getDb().updateTable("outbound_runs").set({ status: "error", error: "Interrupted: the app was restarted.", updated_at: new Date() })
    .where("status", "=", "running").where("updated_at", "<", new Date(Date.now() - LOST_AFTER_MIN * 60_000)).execute();
}

export async function getRun(id: number) {
  return getDb().selectFrom("outbound_runs").selectAll().where("id", "=", id).executeTakeFirst();
}

export async function listRuns(limit = 30) {
  return getDb().selectFrom("outbound_runs").select(["id", "kind", "label", "status", "usd", "error", "result", "created_at", "updated_at"]).orderBy("id", "desc").limit(limit).execute();
}

/** Dollars spent in 24 hours and in 30 days, and whether anything is running now. */
export async function spending(): Promise<{ usd24h: number; usd30d: number; running: number }> {
  return getDb().selectFrom("outbound_runs").select([
    sql<number>`coalesce(sum(usd) filter (where created_at > now() - interval '24 hours'), 0)::float8`.as("usd24h"),
    sql<number>`coalesce(sum(usd) filter (where created_at > now() - interval '30 days'), 0)::float8`.as("usd30d"),
    sql<number>`(count(*) filter (where status = 'running'))::int`.as("running"),
  ]).executeTakeFirstOrThrow();
}
