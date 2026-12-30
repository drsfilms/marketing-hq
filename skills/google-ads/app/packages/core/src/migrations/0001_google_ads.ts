import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`create table google_ads_settings (id integer primary key, data jsonb not null, updated_at timestamptz default now())`.execute(db);
  await sql`insert into google_ads_settings (id, data) values (1, '{}')`.execute(db);
  await sql`create table google_ads_memory (
    client_key text not null, key text not null, value text not null, updated_at timestamptz not null default now(),
    primary key (client_key, key))`.execute(db);
  await sql`create table sync_state (
    source text not null, report text not null, last_success timestamptz, last_error text, newest_day text, through_day text,
    primary key (source, report))`.execute(db);
  await sql`create table google_ads_state (
    source text not null, report text not null, key text not null, data jsonb not null, watched jsonb not null,
    primary key (source, report, key))`.execute(db);
  await sql`create table google_ads_history (
    source text not null, report text not null, key text not null, before_value jsonb not null, after_value jsonb not null,
    changed_at timestamptz not null default now())`.execute(db);
  await sql`create table google_ads_daily (
    source text not null, report text not null, day text not null, key text not null, data jsonb not null,
    primary key (source, report, day, key))`.execute(db);
  await sql`create table google_ads_runs (
    id serial primary key, kind text not null, status text not null default 'running', events jsonb not null default '[]',
    result jsonb, usd double precision not null default 0, error text,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now())`.execute(db);
  // The job, the page and approvals share one spending limit and one account.
  await sql`create unique index google_ads_one_run on google_ads_runs(status) where status = 'running'`.execute(db);
  await sql`create table google_ads_actions (
    id serial primary key, run_id integer not null references google_ads_runs, sending_run integer references google_ads_runs, source text not null, tool text not null,
    input jsonb not null, status text not null, plan jsonb, result jsonb, undo_of integer references google_ads_actions,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now())`.execute(db);
  await sql`create index google_ads_open on google_ads_actions(status, id)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const name of ["google_ads_actions", "google_ads_runs", "google_ads_daily", "google_ads_history", "google_ads_state", "sync_state", "google_ads_memory", "google_ads_settings"]) {
    await db.schema.dropTable(name).execute();
  }
}
