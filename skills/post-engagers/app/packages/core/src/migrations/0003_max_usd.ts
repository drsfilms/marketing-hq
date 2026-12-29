import { Kysely, sql } from "kysely";

// The most a job may spend in all, in US dollars. A retry raises it. Empty on jobs from before this migration.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS max_usd numeric`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE jobs DROP COLUMN IF EXISTS max_usd`.execute(db);
}
