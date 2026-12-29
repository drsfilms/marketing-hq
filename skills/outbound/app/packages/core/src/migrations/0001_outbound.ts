import { type Kysely, sql } from "kysely";

//   outbound_campaigns  one row per Instantly campaign, with its playbook and its reply mode (off | draft | send)
//   outbound_threads    who answers a thread: the agent, a person, or nobody any more
//   outbound_activity   one row per message that was worked on, with the answer. It is what stops a second answer
//   outbound_runs       every check and every test: its steps, its cost, its error
export async function up(db: Kysely<unknown>): Promise<void> {
  const now = sql`now()`;
  await db.schema
    .createTable("outbound_campaigns")
    .addColumn("id", "serial", (col) => col.primaryKey())
    .addColumn("instantly_id", "text", (col) => col.notNull().unique())
    .addColumn("name", "text", (col) => col.notNull())
    .addColumn("instantly_status", "integer")
    .addColumn("reply_mode", "text", (col) => col.notNull().defaultTo("off"))
    .addColumn("playbook", "text", (col) => col.notNull().defaultTo(""))
    .addColumn("inbox_since", "timestamptz")
    .addColumn("last_checked_at", "timestamptz")
    .addColumn("last_error", "text")
    .addColumn("gone", "boolean", (col) => col.notNull().defaultTo(false))
    .addColumn("last_synced_at", "timestamptz")
    .addColumn("created_at", "timestamptz", (col) => col.notNull().defaultTo(now))
    .addColumn("updated_at", "timestamptz", (col) => col.notNull().defaultTo(now))
    .execute();

  await db.schema
    .createTable("outbound_threads")
    .addColumn("thread_id", "text", (col) => col.primaryKey())
    .addColumn("instantly_campaign_id", "text", (col) => col.notNull())
    .addColumn("lead_email", "text")
    .addColumn("status", "text", (col) => col.notNull().defaultTo("open"))
    .addColumn("reply_count", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("created_at", "timestamptz", (col) => col.notNull().defaultTo(now))
    .addColumn("updated_at", "timestamptz", (col) => col.notNull().defaultTo(now))
    .execute();

  await db.schema
    .createTable("outbound_activity")
    .addColumn("email_id", "text", (col) => col.primaryKey())
    .addColumn("thread_id", "text", (col) => col.notNull())
    .addColumn("instantly_campaign_id", "text", (col) => col.notNull())
    .addColumn("lead_email", "text")
    .addColumn("outcome", "text", (col) => col.notNull())
    .addColumn("attempts", "integer", (col) => col.notNull().defaultTo(1))
    .addColumn("subject", "text")
    .addColumn("inbound_body", "text")
    .addColumn("reply_subject", "text")
    .addColumn("reply_body", "text")
    .addColumn("note", "text")
    .addColumn("created_at", "timestamptz", (col) => col.notNull().defaultTo(now))
    .addColumn("updated_at", "timestamptz", (col) => col.notNull().defaultTo(now))
    .execute();
  await db.schema.createIndex("outbound_activity_campaign_updated").on("outbound_activity").columns(["instantly_campaign_id", "updated_at"]).execute();
  await db.schema.createIndex("outbound_activity_thread").on("outbound_activity").columns(["thread_id"]).execute();

  await db.schema
    .createTable("outbound_runs")
    .addColumn("id", "serial", (col) => col.primaryKey())
    .addColumn("kind", "text", (col) => col.notNull())
    .addColumn("label", "text", (col) => col.notNull())
    .addColumn("status", "text", (col) => col.notNull().defaultTo("running"))
    .addColumn("events", "jsonb", (col) => col.notNull().defaultTo(sql`'[]'::jsonb`))
    .addColumn("result", "jsonb")
    .addColumn("usd", "double precision", (col) => col.notNull().defaultTo(0))
    .addColumn("error", "text")
    .addColumn("created_at", "timestamptz", (col) => col.notNull().defaultTo(now))
    .addColumn("updated_at", "timestamptz", (col) => col.notNull().defaultTo(now))
    .execute();
  // Two checks at once could answer the same person twice.
  await db.schema.createIndex("outbound_runs_one_check").unique().on("outbound_runs").column("kind").where(sql<boolean>`kind = 'check' and status = 'running'`).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of ["outbound_runs", "outbound_activity", "outbound_threads", "outbound_campaigns"]) await db.schema.dropTable(table).execute();
}
