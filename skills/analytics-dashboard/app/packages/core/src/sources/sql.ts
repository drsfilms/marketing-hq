import { sql, type Kysely, type RawBuilder, type Transaction } from "kysely";
import { COUNT, type BoardSpec, type Day, type Group, type GroupWeek, type Loaded, type Window } from "../types";

// The numbers of a board as SQL, for the user's own database and for uploaded files. Names of tables and columns come from
// a list the database gave (never from the request) and are quoted by Kysely; dates and labels are parameters.

export type ColumnKind = "date" | "timestamp" | "timestamptz" | "number" | "text";
export interface SqlColumn { expr: RawBuilder<unknown>; kind: ColumnKind }
export interface Relation { from: RawBuilder<unknown>; column(name: string): SqlColumn }

const NONE = "(none)";
const TIMEOUT_MS = 20_000;

/** Runs questions in one transaction that cannot write and that the database ends when it takes too long. */
export function readOnly<DB, T>(db: Kysely<DB>, work: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
  return db.transaction().setAccessMode("read only").execute(async (trx) => {
    await sql`set local statement_timeout = ${sql.lit(TIMEOUT_MS)}`.execute(trx);
    return work(trx);
  });
}

/** A day in UTC. */
function dayOf({ expr, kind }: SqlColumn): RawBuilder<unknown> {
  if (kind === "timestamptz") return sql`(${expr} at time zone 'UTC')::date`;
  return kind === "timestamp" ? sql`${expr}::date` : expr;
}

/** Compares the column itself, so that an index on it helps. */
function within({ expr, kind }: SqlColumn, start: string, end: string): RawBuilder<unknown> {
  const edge = (day: RawBuilder<unknown>) => (kind === "timestamptz" ? sql`(${day}::timestamp at time zone 'UTC')` : day);
  return sql`${expr} >= ${edge(sql`${start}::date`)} and ${expr} < ${edge(sql`(${end}::date + 1)`)}`;
}

export async function loadSql(trx: Kysely<any>, { from, column }: Relation, spec: BoardSpec, window: (Window & { from: string }) | null): Promise<Loaded> {
  const measure = spec.measure === COUNT ? null : column(spec.measure).expr;
  const value = measure ? sql`sum(${measure})::float8` : sql`count(*)::float8`;
  const counted = measure ? sql`${measure} is not null` : sql`true`;
  const label = spec.group ? sql`coalesce(nullif(btrim(${column(spec.group).expr}::text), ''), ${sql.lit(NONE)})` : null;
  const date = window && spec.date ? column(spec.date) : null;
  const inWindow = date && window ? sql`${counted} and ${within(date, window.start, window.end)}` : counted;
  const rows = async <T>(query: RawBuilder<unknown>) => (await query.execute(trx)).rows as T[];
  const out: Loaded = { daily: [], groups: [], matrix: [], total: null, latest: null };

  if (label) {
    out.groups = await rows<Group>(sql`select ${label} as label, ${value} as value from ${from} where ${inWindow} group by 1 order by 2 desc, 1 limit 8`);
  }
  if (!date || !window) {
    out.total = (await rows<{ value: number | null }>(sql`select ${value} as value from ${from} where ${counted}`))[0]?.value ?? 0;
    return clean(out);
  }
  out.daily = await rows<Day>(sql`select to_char(${dayOf(date)}, 'YYYY-MM-DD') as day, ${value} as value from ${from}
    where ${counted} and ${within(date, window.from, window.end)} group by 1 order by 1 limit 800`);
  if (label && out.groups.length) {
    // The top groups of the whole window, then every week of them: a limit over the weeks would drop the newest ones.
    const top = sql.join(out.groups.slice(0, 6).map((row) => sql`${row.label}`));
    out.matrix = await rows<GroupWeek>(sql`select ${label} as label, to_char(date_trunc('week', ${dayOf(date)}::timestamp), 'YYYY-MM-DD') as week, ${value} as value
      from ${from} where ${inWindow} and ${label} in (${top}) group by 1, 2 order by 2, 3 desc limit 400`);
  }
  if (!out.daily.some((row) => row.day >= window.start)) {
    out.latest = (await rows<{ day: string | null }>(sql`select to_char(max(${dayOf(date)}), 'YYYY-MM-DD') as day from ${from} where ${counted}`))[0]?.day ?? null;
  }
  return clean(out);
}

/** A driver may give NaN or text for a number that JSON cannot hold. */
function clean(out: Loaded): Loaded {
  for (const row of [...out.daily, ...out.groups, ...out.matrix]) row.value = finite(row.value);
  if (out.total !== null) out.total = finite(out.total);
  return out;
}
const finite = (value: unknown): number => (Number.isFinite(Number(value)) ? Number(value) : 0);
