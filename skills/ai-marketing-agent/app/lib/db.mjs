// Postgres, or PGlite locally when DATABASE_URL is not set.
// db({ memory: true }) gives a throwaway in-memory database (offline tests: never touches
// DATABASE_URL or .data/).
import fs from "node:fs";

let impl;

export async function db(opts = {}) {
  if (opts.memory) return memoryDb();
  if (impl) return impl;
  if (process.env.DATABASE_URL) {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
    impl = {
      q: (sql, params) => pool.query(sql, params),
      // session-level advisory lock on one pooled client
      async withLock(key, fn) {
        const c = await pool.connect();
        try {
          const { rows } = await c.query("select pg_try_advisory_lock($1) as ok", [key]);
          if (!rows[0].ok) return undefined;
          try {
            return await fn();
          } finally {
            await c.query("select pg_advisory_unlock($1)", [key]);
          }
        } finally {
          c.release();
        }
      },
    };
  } else {
    fs.mkdirSync(".data", { recursive: true });
    impl = await lite(".data/pglite");
  }
  await migrate(impl);
  return impl;
}

async function lite(dir) {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = dir ? new PGlite(dir) : new PGlite();
  let chain = Promise.resolve();
  const held = new Set();
  return {
    // one query at a time; a failed query must not block the ones after it
    q: (sql, params) => {
      const run = chain.then(() => pg.query(sql, params));
      chain = run.catch(() => {});
      return run;
    },
    async withLock(key, fn) {
      if (held.has(key)) return undefined;
      held.add(key);
      try {
        return await fn();
      } finally {
        held.delete(key);
      }
    },
  };
}

async function memoryDb() {
  const d = await lite(null);
  await migrate(d);
  return d;
}

async function migrate(d) {
  await d.q(`create table if not exists runs (
    id text primary key,
    token text not null,
    channel text,
    channel_type text,
    thread_ts text,
    msg_ts text,
    thread_key text not null,
    user_id text,
    user_name text,
    prompt text not null,
    files jsonb not null default '[]',
    status text not null default 'queued',
    status_ts text,
    sandbox text,                               -- the name of the sandbox it works in
    steps jsonb not null default '[]',
    step_count int not null default 0,
    result text,
    ui jsonb,                                   -- the card it answered with, if any
    error text,
    out_files jsonb not null default '[]',      -- delivered to the person
    shared_files jsonb not null default '[]',   -- lent to a tool until the run ends
    usd numeric not null default 0,             -- models and tools so far
    cost numeric,                               -- models, tools and sandbox time, set when it ends
    cancel boolean not null default false,
    -- the worker's last report, kept until the end of the run is fully saved (so that can be resumed)
    done_body jsonb,
    done_stage text,
    done_tries int not null default 0,
    created_at timestamptz not null default now(),
    started_at timestamptz,
    heartbeat_at timestamptz,
    finished_at timestamptz
  )`);
  await d.q(`create unique index if not exists runs_msg on runs (channel, msg_ts) where msg_ts is not null`);
  await d.q(`create index if not exists runs_status on runs (status, created_at)`);
  // session_key, workspace_key: the stored files of the thread's last run that finished
  await d.q(`create table if not exists threads (
    key text primary key,
    channel text,
    thread_ts text,
    session_id text,
    session_key text,
    workspace_key text,
    workspace_bytes bigint not null default 0,
    files jsonb not null default '[]',
    runs int not null default 0,
    updated_at timestamptz not null default now()
  )`);
  await d.q(`create table if not exists sandboxes (
    id serial primary key,
    name text not null,
    image_key text,
    created_at timestamptz not null default now(),
    last_used_at timestamptz not null default now(),
    stopped_at timestamptz,
    note text
  )`);
  await d.q(`create index if not exists sandboxes_name on sandboxes (name)`);
  await d.q(`create table if not exists settings (key text primary key, value text not null, updated_at timestamptz not null default now())`);
  // one row for each paid model answer ('llm') and tool call ('tool'), with the time it was spent
  await d.q(`create table if not exists spend (
    id serial primary key,
    at timestamptz not null default now(),
    kind text not null,
    run_id text,
    usd numeric not null,
    note text
  )`);
  await d.q(`create index if not exists spend_at on spend (at)`);
  // what was pasted on the setup page, encrypted (used when the app's secrets are not set). One row.
  await d.q(`create table if not exists slack_tokens (
    id int primary key default 1 check (id = 1),
    bot_token text,
    signing_secret text,
    team text,
    team_id text,
    app_id text,
    updated_at timestamptz not null default now()
  )`);
  await d.q(`create table if not exists slack_events (id text primary key, at timestamptz not null default now())`);
  await d.q(`create table if not exists brain_log (
    id serial primary key,
    run_id text,
    changed jsonb not null,
    at timestamptz not null default now()
  )`);
}
