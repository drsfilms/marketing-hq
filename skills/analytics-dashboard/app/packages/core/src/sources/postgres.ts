import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";
import { z } from "zod";
import { envSlice } from "../config";
import type { Field, FieldType, Source } from "../types";
import { loadSql, readOnly, type ColumnKind } from "./sql";

// One Postgres database of the user's, read and never written: SOURCE_DATABASE_URL.

type Db = Kysely<Record<string, never>>;
const held = globalThis as unknown as { __sourceDb?: Db };

const urlOf = () => envSlice(z.object({ SOURCE_DATABASE_URL: z.string().optional() })).SOURCE_DATABASE_URL?.trim();
export const databaseConnected = (): boolean => Boolean(held.__sourceDb || urlOf());

function open(): Db {
  if (held.__sourceDb) return held.__sourceDb;
  const url = urlOf();
  if (!url) throw new Error("No database is connected: set the SOURCE_DATABASE_URL secret.");
  const pool = new Pool({ connectionString: url, max: 3, connectionTimeoutMillis: 10_000, query_timeout: 30_000, idleTimeoutMillis: 60_000 });
  pool.on("error", (error) => console.error(`source database: ${error.message}`));
  return (held.__sourceDb = new Kysely<Record<string, never>>({ dialect: new PostgresDialect({ pool }) }));
}

/** Tests read another database than the one in the environment. */
export function useSourceDb(db: Kysely<any> | undefined): void {
  held.__sourceDb = db;
}

async function ask<T>(work: Parameters<typeof readOnly<Record<string, never>, T>>[1]): Promise<T> {
  const db = open();
  try {
    return await readOnly(db, work);
  } catch (error) {
    const { code, message } = error as Error & { code?: string };
    if (code === "57014") throw new Error("The database took longer than 20 seconds. Choose fewer days, or ask for an index on the date column.");
    throw new Error(`The database answered: ${message || code || "nothing"}`);
  }
}

const KINDS: Record<string, ColumnKind> = {
  date: "date", "timestamp without time zone": "timestamp", "timestamp with time zone": "timestamptz",
  smallint: "number", integer: "number", bigint: "number", numeric: "number", real: "number", "double precision": "number", money: "number",
  text: "text", "character varying": "text", character: "text", boolean: "text", "USER-DEFINED": "text", uuid: "text",
};
const isId = (name: string) => /(^|_)(id|uuid)$/i.test(name) || /[a-z]Id$/.test(name);

function typeOf(name: string, kind: ColumnKind): FieldType {
  if (kind === "number" || kind === "text") return isId(name) ? "id" : kind;
  return "date";
}

interface Found { schema: string; table: string; columns: { name: string; type: string; kind: ColumnKind }[] }

/** What this login may read, from the database's own catalogue. */
async function discover(trx: Kysely<any>, only?: string): Promise<Found[]> {
  const { rows } = await sql<{ schema: string; table: string; name: string; type: string }>`
    select table_schema as schema, table_name as "table", column_name as name, data_type as type from information_schema.columns
    where table_schema not in ('pg_catalog', 'information_schema') and table_schema not like 'pg\\_%'
      and (${only ?? null}::text is null or table_schema || '.' || table_name = ${only ?? null}::text)
    order by table_schema, table_name, ordinal_position limit 20000`.execute(trx);
  const tables = new Map<string, Found>();
  for (const row of rows) {
    const id = `${row.schema}.${row.table}`;
    const found = tables.get(id) ?? { schema: row.schema, table: row.table, columns: [] };
    const kind = KINDS[row.type];
    if (kind && found.schema === row.schema) found.columns.push({ name: row.name, type: row.type, kind });
    tables.set(id, found);
  }
  return [...tables.values()];
}

async function find(trx: Kysely<any>, table: string): Promise<Found> {
  const [found] = await discover(trx, table);
  if (!found) throw new Error(`There is no table ${table} that this login can read.`);
  return found;
}

/** Whether the login could also change data. The app never does, but such a login is more than it needs. */
export const canWrite = (): Promise<boolean> => ask(async (trx) => {
  const { rows } = await sql<{ yes: boolean }>`
    select coalesce(bool_or(has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE')), false) as yes from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_%'`.execute(trx);
  return Boolean(rows[0]?.yes);
});

export const postgres: Source = {
  keep: 5,
  zone: "UTC",
  tables: () => ask(async (trx) => (await discover(trx)).map(({ schema, table, columns }) => ({
    id: `${schema}.${table}`, name: schema === "public" ? table : `${schema}.${table}`, about: `${columns.length} columns`,
  }))),
  fields: (table) => ask(async (trx) => ({
    countable: true,
    fields: (await find(trx, table)).columns.map(({ name, kind }): Field => ({ name, label: name, type: typeOf(name, kind) })),
  })),
  load: (spec, window) => ask(async (trx) => {
    const { schema, table, columns } = await find(trx, spec.table);
    return loadSql(trx, {
      from: sql.id(schema, table),
      column(name) {
        const known = columns.find((c) => c.name === name);
        if (!known) throw new Error(`There is no column ${name} in ${spec.table}.`);
        return { kind: known.kind, expr: known.type === "money" ? sql`${sql.id(known.name)}::numeric` : sql.id(known.name) };
      },
    }, spec, window);
  }),
};
