import { sql, type Kysely } from "kysely";
import { TEAM_ROLE } from "./index";
import type { Database } from "./types";

const TEAM_INSERT_TABLES = ["segments", "segment_versions", "exports", "refresh_requests"];
/** What the team pages never read: the API keys, and HubSpot's own records with notes, people and form answers. */
const HIDDEN_TABLES = ["api_keys", "hs_company", "hs_contact", "hs_deal", "hs_note", "hs_link", "hs_submission"];

/** Makes (or updates) the role with few rights that team reads use. Needs a database user that may create roles. */
export async function syncTeamRole(owner: Kysely<Database>, password: string): Promise<void> {
  await owner.transaction().execute(async (db) => {
    const role = sql.id(TEAM_ROLE);
    const { rows } = await sql`select 1 from pg_roles where rolname = ${TEAM_ROLE}`.execute(db);
    const pw = sql.raw(`'${password.replace(/'/g, "''")}'`); // a role's password cannot be a query parameter
    if (rows.length) await sql`alter role ${role} login password ${pw}`.execute(db);
    else await sql`create role ${role} login password ${pw}`.execute(db);
    const dbName = (await sql<{ d: string }>`select current_database() as d`.execute(db)).rows[0].d;
    await sql`grant connect on database ${sql.id(dbName)} to ${role}`.execute(db);
    await sql`grant usage on schema public to ${role}`.execute(db);
    await sql`revoke all on all tables in schema public from ${role}`.execute(db);
    await sql`grant select on all tables in schema public to ${role}`.execute(db);
    for (const t of HIDDEN_TABLES) await sql`revoke select on ${sql.id(t)} from ${role}`.execute(db);
    for (const t of TEAM_INSERT_TABLES) await sql`grant insert on ${sql.id(t)} to ${role}`.execute(db);
    await sql`grant update (version, filters, name, description, updated_at) on segments to ${role}`.execute(db);
    await sql`grant usage, select on all sequences in schema public to ${role}`.execute(db);
    await sql`alter role ${role} set default_transaction_read_only = on`.execute(db);
  });
}
