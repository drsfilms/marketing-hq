import { createHash } from "node:crypto";
import { sql } from "kysely";
import { getDb } from "./db/index";

// Answers of Google and of the user's database are kept for some minutes, so that opening a page does not ask them again.
// When the source is down, an answer of the last day is better than none; the page says how old it is.

export interface Kept<T> { value: T; at: string; problem: string | null }
const asking = new Map<string, Promise<Kept<unknown>>>();
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function cached<T>(what: unknown, minutes: number, fresh: boolean, load: () => Promise<T>): Promise<Kept<T>> {
  if (!minutes) return { value: await load(), at: new Date().toISOString(), problem: null };
  const key = createHash("sha256").update(JSON.stringify(what)).digest("hex");
  const db = getDb();
  const row = await db.selectFrom("analytics_cache").selectAll().where("key", "=", key).executeTakeFirst();
  const old = row && { value: row.value as T, at: row.created_at.toISOString(), problem: null };
  const age = row ? Date.now() - row.created_at.getTime() : Infinity;
  if (old && !fresh && age < minutes * 60_000) return old;
  // Two people who open the same board at once ask once.
  const running = asking.get(key) ?? ask().finally(() => asking.delete(key));
  asking.set(key, running);
  return running as Promise<Kept<T>>;

  async function ask(): Promise<Kept<T>> {
    try {
      const value = await load();
      const now = new Date();
      await db.insertInto("analytics_cache").values({ key, value: JSON.stringify(value), created_at: now })
        .onConflict((c) => c.column("key").doUpdateSet({ value: JSON.stringify(value), created_at: now })).execute();
      await db.deleteFrom("analytics_cache").where("created_at", "<", sql<Date>`now() - interval '1 day'`).execute();
      return { value, at: now.toISOString(), problem: null };
    } catch (error) {
      if (old && age < 86_400_000) return { ...old, problem: messageOf(error) };
      throw error;
    }
  }
}
