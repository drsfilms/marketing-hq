import { Migrator, type Kysely } from "kysely";
import { MIGRATIONS } from "../migrations/index";
import type { Database } from "./types";

/** Applies every pending migration (src/migrations/index.ts). Kysely keeps what was applied in kysely_migration and takes a lock. */
export async function migrate(db: Kysely<Database>, log: (m: string) => void = console.log): Promise<number> {
  const { error, results } = await new Migrator({ db, provider: { getMigrations: async () => MIGRATIONS } }).migrateToLatest();
  const applied = (results ?? []).filter((r) => r.status === "Success");
  for (const r of applied) log(`Applied ${r.migrationName}`);
  if (error) throw error;
  return applied.length;
}
