import { sql, type Kysely } from "kysely";
import { words } from "../google-ads/types";

export async function up(db: Kysely<unknown>) {
  await sql`alter table google_ads_actions add column seeded_by text, add column sent_at timestamptz`.execute(db);
  await sql`update google_ads_actions set approved_by = null, sending_run = null where status = 'waiting'`.execute(db);
  await sql`update google_ads_actions a set sent_at = r.created_at from google_ads_runs r
    where a.sending_run = r.id and a.applied_at is null`.execute(db);

  // Use the same word comparison for old rows without waiting for another sync.
  type Term = { source: string; day: string; key: string; term: string };
  let last: Term | undefined;
  for (;;) {
    const after = last ? sql`and (source, day, key) > (${last.source}, ${last.day}, ${last.key})` : sql``;
    const { rows } = await sql<Term>`select source, day, key, data->>'searchTerm' as term from google_ads_daily
      where report = 'searchTermDays' ${after} order by source, day, key limit 2000`.execute(db);
    if (!rows.length) break;
    const batch = rows.map(({ term, ...id }) => ({ ...id, words: words(term) }));
    await sql`update google_ads_daily d set data = jsonb_set(d.data, '{words}', to_jsonb(i.words))
      from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) i(source text, day text, key text, words text)
      where d.report = 'searchTermDays' and (d.source, d.day, d.key) = (i.source, i.day, i.key)`.execute(db);
    last = rows.at(-1);
  }
}
