import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
const { pool } = createRequire(import.meta.url)("../../../src/database.js");

export interface ReportsQueryResult {
  columns: string[];
  results: Record<string, unknown>[];
  /** Set by `reportsQueryAllowMissing` when Postgres has no such table. */
  missingTable?: boolean;
}

export class ReportsQueryError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(`Reports query failed: ${status} ${body.slice(0, 500)}`);
    this.name = "ReportsQueryError";
    this.status = status;
    this.body = body;
  }
}

export type ReportsQueryFn = (
  sql: string,
  parameters?: unknown[],
) => Promise<ReportsQueryResult>;

const queryOverride = new AsyncLocalStorage<ReportsQueryFn>();

/** Run `fn` with a reports query stand-in. */
export function withReportsQuery<T>(
  query: ReportsQueryFn,
  fn: () => Promise<T>,
): Promise<T> {
  return queryOverride.run(query, fn);
}

export function reportsConfigured(): boolean { return true; }
export async function reportsQuery(sql: string, parameters: unknown[] = []): Promise<ReportsQueryResult> {
  const query = queryOverride.getStore();
  if (query) return query(sql,parameters);
  const { rows, fields } = await pool.query(sql,parameters);
  return { results:rows, columns:fields.map((f:{name:string}) => f.name) };
}

export function schemaFromClient(_client: unknown) { return "google"; }

function reportsErrorText(error: unknown): string {
  if (error instanceof ReportsQueryError) return error.body;
  if (error instanceof Error) return error.message;
  return String(error);
}

export function isUnknownTableError(error: unknown): boolean {
  return (error as {code?:string})?.code === "42P01" || /unknown table/i.test(reportsErrorText(error));
}

/** Missing Postgres column — do not match on the SQL text we sent. */
export function isUnknownColumnError(error: unknown): boolean {
  return (error as {code?:string})?.code === "42703" || /unknown (expression )?identifier|there('| i)s no column|missing columns?:/i.test(
    reportsErrorText(error),
  );
}

/**
 * Same as `reportsQuery`, but a missing report table returns empty
 * rows with `missingTable: true` so callers can fall back to Ads search.
 */
export async function reportsQueryAllowMissing(
  sql: string,
  parameters: unknown[] = [],
): Promise<ReportsQueryResult> {
  try {
    return await reportsQuery(sql, parameters);
  } catch (error) {
    if (isUnknownTableError(error)) {
      return { columns: [], results: [], missingTable: true };
    }
    throw error;
  }
}

/** Digits-only id for interpolating into reports SQL. Strips Ads dashes. */
export function quoteNumericId(value: string, label = "id"): string {
  const id = value.replace(/-/g, "");
  if (!/^\d+$/.test(id)) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return id;
}
