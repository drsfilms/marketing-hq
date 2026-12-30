import { Kysely, sql } from "kysely";

// The part of HubSpot this app reads, copied from HubSpot's API by hubspot-sync.ts (HubSpot itself is never written).
// `properties` holds the requested HubSpot properties as HubSpot gives them, all text; an empty one is left out.
// hs_link says which companies a deal, contact or note belongs to.
export async function up(db: Kysely<unknown>): Promise<void> {
  for (const table of ["hs_company", "hs_deal", "hs_contact", "hs_note"]) {
    await db.schema
      .createTable(table)
      .addColumn("id", "text", (c) => c.primaryKey())
      .addColumn("properties", "jsonb", (c) => c.notNull())
      .addColumn("created_at", "timestamptz")
      .addColumn("updated_at", "timestamptz")
      .addColumn("synced_at", "timestamptz", (c) => c.notNull().defaultTo(sql`now()`))
      .execute();
  }
  await sql`create index hs_company_domain_idx on hs_company (lower(properties->>'domain'))`.execute(db);
  await sql`create index hs_company_stage_idx on hs_company ((properties->>'lifecyclestage'))`.execute(db);
  await sql`create index hs_contact_email_idx on hs_contact (lower(properties->>'email'))`.execute(db);

  await db.schema
    .createTable("hs_link")
    .addColumn("from_type", "text", (c) => c.notNull()) // deal | contact | note
    .addColumn("from_id", "text", (c) => c.notNull())
    .addColumn("company_id", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("hs_link_pk", ["from_type", "from_id", "company_id"])
    .execute();
  await db.schema.createIndex("hs_link_company_idx").on("hs_link").columns(["company_id", "from_type"]).execute();

  await db.schema
    .createTable("hs_submission")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("form_id", "text", (c) => c.notNull())
    .addColumn("email", "text") // lower case
    .addColumn("submitted_at", "timestamptz", (c) => c.notNull())
    .addColumn("synced_at", "timestamptz", (c) => c.notNull().defaultTo(sql`now()`))
    .execute();
  await db.schema.createIndex("hs_submission_form_idx").on("hs_submission").columns(["form_id", "email", "submitted_at"]).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of ["hs_submission", "hs_link", "hs_note", "hs_contact", "hs_deal", "hs_company"]) await db.schema.dropTable(table).execute();
}
