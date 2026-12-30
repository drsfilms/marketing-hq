import { sql, type Kysely } from "kysely";
import { words } from "../google-ads/types";

export async function up(db: Kysely<unknown>) {
  type Term = { source: string; day: string; key: string; term: string };
  const { rows } = await sql<Term>`select source, day, key, data->>'searchTerm' as term from google_ads_daily
    where report = 'searchTermDays' and (data->>'words') collate "C" ~ ${"[\uFE00-\uFE0F\u20E3]"}`.execute(db);
  for (const row of rows) {
    await sql`update google_ads_daily set data = jsonb_set(data, '{words}', to_jsonb(${words(row.term)}::text))
      where report = 'searchTermDays' and source = ${row.source} and day = ${row.day} and key = ${row.key}`.execute(db);
  }
}
