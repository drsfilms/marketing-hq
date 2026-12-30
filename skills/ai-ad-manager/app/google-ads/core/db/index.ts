import { Kysely, PostgresDialect } from "kysely";
import { createRequire } from "node:module";
const { pool } = createRequire(import.meta.url)("../../../src/database.js");
import type {
  GoogleAdsActionsTable,
  GoogleAdsMemoryTable,
  GoogleAdsRunsTable,
} from "../google-ads/tables";

// Shim for the google-ads kit's `getDb()`. The rest of the app talks to the
// same Postgres through src/db.js (plain pg); the kit's three tables are
// created by src/migrate.js alongside everything else.
export interface Database {
  google_ads_memory: GoogleAdsMemoryTable;
  google_ads_runs: GoogleAdsRunsTable;
  google_ads_actions: GoogleAdsActionsTable;
}

let db: Kysely<Database> | null = null;

export function getDb(): Kysely<Database> {
  db ??= new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  return db;
}

export async function destroyDb(): Promise<void> {
  if (!db) return;
  await db.destroy();
  db = null;
}
