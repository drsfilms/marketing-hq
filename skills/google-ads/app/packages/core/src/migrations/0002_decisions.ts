import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>) {
  await sql`alter table google_ads_actions add column approved_by text, add column refused_by text,
    add column undo_by text, add column checked_by text, add column applied_at timestamptz`.execute(db);
  await sql`update google_ads_actions set applied_at = updated_at where status = 'applied'`.execute(db);
  // Copy the selected notes before removing the old setting. Keep the originals.
  await sql`insert into google_ads_memory (client_key, key, value, updated_at)
    select 'default', key, value, updated_at from google_ads_memory
    where client_key <> 'default' and client_key = (select data->>'client_key' from google_ads_settings where id = 1)
    on conflict (client_key, key) do update set value = excluded.value, updated_at = excluded.updated_at`.execute(db);
  await sql`update google_ads_settings set data = data - 'client_key' where id = 1`.execute(db);
}
