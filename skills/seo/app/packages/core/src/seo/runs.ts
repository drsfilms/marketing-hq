import { Budget } from "@app/client";
import { sql } from "kysely";
import { getDb } from "../db/index";

// Every article, test and refresh is one row in seo_runs: its steps, its result, what it cost, and why it failed. It runs
// in the server (a click) or in a job of its own (the schedule). Both write here, so the page shows both.

export interface RunEvent {
  stage: string;
  detail: string;
}

export interface Run {
  id: number;
  budget: Budget;
  emit: (stage: string, detail: string) => Promise<void>;
}

export type RunKind = "article" | "test" | "refresh";

const HEARTBEAT = 30_000;
const LOST_AFTER_MIN = 5;

const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Runs `work` as a row of seo_runs. The row holds what `work` returns; an error is saved and thrown on. */
export async function withRun<T>(what: { kind: RunKind; label: string; keywordId?: number; limitUsd: number; onStart?: (id: number) => void }, work: (run: Run) => Promise<T>): Promise<T> {
  const db = getDb();
  const { id } = await db.insertInto("seo_runs").values({ kind: what.kind, label: what.label, keyword_id: what.keywordId ?? null, events: json([]) }).returning("id").executeTakeFirstOrThrow();
  what.onStart?.(id);
  const budget = new Budget(what.limitUsd);
  const save = (set: { status?: string; error?: string; result?: ReturnType<typeof json> } = {}) =>
    db.updateTable("seo_runs").set({ ...set, usd: budget.usd, updated_at: new Date() }).where("id", "=", id).execute();
  const events: RunEvent[] = [];
  const emit = async (stage: string, detail: string): Promise<void> => {
    console.log(`${what.kind} ${id} ${stage}: ${detail}`);
    events.push({ stage, detail: detail.slice(0, 2000) });
    await db.updateTable("seo_runs").set({ events: json(events), usd: budget.usd, updated_at: new Date() }).where("id", "=", id).execute();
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
const shared = globalThis as unknown as { __seoWorking?: Set<Promise<unknown>> };
const working = () => (shared.__seoWorking ??= new Set());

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
    () => reject(new Error("There is nothing to do: the queue is empty.")), // no effect once the row exists
    (error) => { reject(error); throw error; },
  )));
}

/** Rows whose process is gone (a deploy, a crash) end as errors, and their keywords can be started again. */
export async function recoverRuns(): Promise<void> {
  const db = getDb();
  const lost = await db.updateTable("seo_runs").set({ status: "error", error: "Interrupted: the app was restarted. Start it again.", updated_at: new Date() })
    .where("status", "=", "running").where("updated_at", "<", new Date(Date.now() - LOST_AFTER_MIN * 60_000)).returning("keyword_id").execute();
  const keywords = lost.map((r) => r.keyword_id).filter((id): id is number => id !== null);
  if (keywords.length) {
    await db.updateTable("seo_keywords").set({ status: "failed", last_error: "Interrupted: the app was restarted.", updated_at: new Date() })
      .where("id", "in", keywords).where("status", "=", "generating").execute();
  }
}

export async function getRun(id: number) {
  return getDb().selectFrom("seo_runs").selectAll().where("id", "=", id).executeTakeFirst();
}

export async function listRuns(limit = 30) {
  return getDb().selectFrom("seo_runs").select(["id", "kind", "label", "status", "usd", "error", "created_at", "updated_at"]).orderBy("id", "desc").limit(limit).execute();
}

/** Dollars spent in the last 30 days, and whether anything is running now. */
export async function spending(): Promise<{ usd30d: number; running: number }> {
  const row = await getDb().selectFrom("seo_runs").select([
    sql<number>`coalesce(sum(usd) filter (where created_at > now() - interval '30 days'), 0)::float8`.as("usd30d"),
    sql<number>`(count(*) filter (where status = 'running'))::int`.as("running"),
  ]).executeTakeFirstOrThrow();
  return row;
}
