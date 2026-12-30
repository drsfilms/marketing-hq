import { Budget } from "@app/client";
import { sql } from "kysely";
import { coreEnv } from "../config";
import { getDb } from "../db/index";

export interface RunEvent {
  stage: string;
  detail: string;
}

export interface Run {
  kind: string;
  id: number;
  budget: Budget;
  operations: number;
  writes: number;
  emit: (stage: string, detail: string) => Promise<void>;
}

const HEARTBEAT = 30_000;
const LOST_AFTER_MIN = 5;
const heartbeatCutoff = () => new Date(Date.now() - LOST_AFTER_MIN * 60_000);

export const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class CheckRunning extends Error {}

/** What the model may still cost: the daily limit less the last 24 hours. */
export async function left(): Promise<number> {
  const { usd } = await getDb().selectFrom("google_ads_runs").select(sql<number>`coalesce(sum(usd), 0)::float8`.as("usd"))
    .where("updated_at", ">", sql<Date>`now() - interval '24 hours'`).executeTakeFirstOrThrow();
  return Math.max(0, coreEnv().DAILY_LIMIT_USD - usd);
}

/** Runs `work` as a row of google_ads_runs. The row holds what `work` returns; an error is saved and thrown on. */
export async function withRun<T>(what: { kind: string; limitUsd?: number; onStart?: (id: number) => void }, work: (run: Run) => Promise<T>): Promise<T> {
  const db = getDb();
  await recoverRuns();
  const row = await db.insertInto("google_ads_runs").values({ kind: what.kind }).onConflict((oc) => oc.doNothing()).returning("id").executeTakeFirst();
  if (!row) throw new CheckRunning("A run is already in progress. Look again in a minute.");
  const { id } = row;
  what.onStart?.(id);
  const budget = new Budget(0);
  const save = (set: { status?: string; error?: string; result?: ReturnType<typeof json>; events?: ReturnType<typeof json> } = {}) =>
    db.updateTable("google_ads_runs").set({ ...set, usd: budget.usd, updated_at: new Date() }).where("id", "=", id).where("status", "=", "running").returning("id").executeTakeFirstOrThrow();
  const events: RunEvent[] = [];
  const emit = async (stage: string, detail: string): Promise<void> => {
    events.push({ stage, detail: detail.slice(0, 16000) });
    await save({ events: json(events) });
  };
  const beat = setInterval(() => void save().catch(() => {}), HEARTBEAT);
  try {
    budget.limit = Math.min(what.limitUsd ?? 1, await left());
    const result = await work({ id, kind: what.kind, budget, emit, operations: 0, writes: 0 });
    await save({ status: "done", result: json(result ?? null) });
    return result;
  } catch (error) {
    await save({ status: "error", error: messageOf(error).slice(0, 2000) });
    throw error;
  } finally {
    clearInterval(beat);
  }
}

// Keep background promises until their rows settle.
const shared = globalThis as unknown as { __google_adsWorking?: Set<Promise<unknown>> };
const working = () => (shared.__google_adsWorking ??= new Set());

export function inBackground(work: Promise<unknown>): void {
  const done: Promise<unknown> = work.catch((error) => console.error(messageOf(error))).finally(() => working().delete(done));
  working().add(done);
}
/** For tests. */
export const settled = async (): Promise<void> => { while (working().size) await Promise.all(working()); };

/** Starts `work` in the background and returns as soon as its row exists. `start` is given the function that says so. */
export function startRun(start: (onStart: (id: number) => void) => Promise<unknown>): Promise<number> {
  return new Promise((resolve, reject) => inBackground(start(resolve).then(
    () => reject(new Error("There was nothing to do.")), // no effect once the row exists
    (error) => { reject(error); throw error; },
  )));
}

export async function recoverRuns(): Promise<void> {
  await getDb().transaction().execute(async (tx) => {
    await tx.updateTable("google_ads_runs").set({ status: "error", error: "Run interrupted.", updated_at: new Date() })
      .where("status", "=", "running").where("updated_at", "<", heartbeatCutoff()).execute();

    // A run can end after failing to save an answer. An approval has its own sending run.
    const ended = tx.selectFrom("google_ads_runs").select("id").where("status", "!=", "running");
    await tx.updateTable("google_ads_actions").set({
      status: sql<string>`case when plan->'validateOnly' = 'true'::jsonb then 'refused' else 'unknown' end`,
      result: json({ ok: false, error: "Run ended before the answer was saved." }), updated_at: new Date(),
    }).where("status", "=", "sending").where("sending_run", "in", ended).execute();
    await tx.updateTable("google_ads_actions").set({ status: "refused", updated_at: new Date() })
      .where("status", "=", "checking").where("run_id", "in", ended).execute();
  });
}

export async function getRun(id: number) {
  return getDb().selectFrom("google_ads_runs").selectAll().where("id", "=", id).executeTakeFirst();
}

export async function listRuns(limit = 30) {
  return getDb().selectFrom("google_ads_runs").select(["id", "kind", "status", "usd", "error", "result", "created_at", "updated_at"]).orderBy("id", "desc").limit(limit).execute();
}

/** Dollars spent in 24 hours and in 30 days, and whether anything is running now. */
export async function spending(): Promise<{ usd24h: number; usd30d: number; running: number }> {
  return getDb().selectFrom("google_ads_runs").select([
    sql<number>`coalesce(sum(usd) filter (where updated_at > now() - interval '24 hours'), 0)::float8`.as("usd24h"),
    sql<number>`coalesce(sum(usd) filter (where updated_at > now() - interval '30 days'), 0)::float8`.as("usd30d"),
    sql<number>`(count(*) filter (where status = 'running' and updated_at >= ${heartbeatCutoff()}))::int`.as("running"),
  ]).executeTakeFirstOrThrow();
}
