import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";
import { migrate } from "../src/db/migrate";
import type { Database } from "../src/db/types";
import { syncFieldDefinitions } from "../src/tam/dictionary";

// Each test file gets its own throwaway database on the local Postgres (npm run db:local).
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/postgres";

export async function freshDb(name: string): Promise<{ db: Kysely<Database>; url: string; drop: () => Promise<void> }> {
  const dbName = `tam_test_${name}_${process.pid}`;
  const admin = new Pool({ connectionString: ADMIN_URL });
  await admin.query(`drop database if exists ${dbName}`);
  await admin.query(`create database ${dbName}`);
  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${dbName}`);
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: url }) }) });
  await migrate(db, () => {});
  await syncFieldDefinitions(db);
  return {
    db,
    url,
    drop: async () => {
      await db.destroy();
      // The pool's connections may take a moment to close; forcing them out would surface as an error in the test.
      for (let n = 0; ; n++) {
        try { await admin.query(`drop database if exists ${dbName}`); break; } catch (e) {
          if ((e as { code?: string }).code !== "55006" || n >= 40) throw e;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      await admin.end();
    },
  };
}

export function tmpFile(name: string, content: string): string {
  const p = path.join(mkdtempSync(path.join(tmpdir(), "tam-fixture-")), name);
  writeFileSync(p, content);
  return p;
}

export async function count(db: Kysely<Database>, table: keyof Database, where = "true"): Promise<number> {
  const r = await sql<{ n: number }>`select count(*)::int as n from ${sql.table(table)} where ${sql.raw(where)}`.execute(db);
  return r.rows[0].n;
}
