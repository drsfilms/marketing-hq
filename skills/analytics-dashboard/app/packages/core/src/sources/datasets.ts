import { sql } from "kysely";
import { getDb } from "../db/index";
import { COUNT, type CsvColumn, type Dataset, type Source } from "../types";
import { readCsv } from "./csv";
import { loadSql, readOnly } from "./sql";

// Uploaded files. A row is one jsonb of { c0: …, c1: … }: numbers as numbers, dates as YYYY-MM-DD.

let importing = 0;
export const busy = (): boolean => importing > 0;

const idOf = (table: string): number => (/^\d{1,9}$/.test(table) ? Number(table) : 0);
export class Gone extends Error {}

async function one(id: number) {
  const row = await getDb().selectFrom("analytics_datasets").selectAll().where("id", "=", id).executeTakeFirst();
  if (!row) throw new Gone("There is no such file. It may have been deleted.");
  return row;
}

export async function listDatasets(): Promise<Dataset[]> {
  const db = getDb();
  const [rows, boards] = await Promise.all([
    db.selectFrom("analytics_datasets").selectAll().orderBy("name").orderBy("id").execute(),
    db.selectFrom("analytics_boards").select(["name", "table_id"]).where("source", "=", "csv").orderBy("id").execute(),
  ]);
  return rows.map((row) => ({
    id: row.id, name: row.name, columns: row.columns, rows: row.row_count, updated_at: row.updated_at.toISOString(),
    boards: boards.filter((board) => board.table_id === String(row.id)).map((board) => board.name),
  }));
}

/** Imports a file as a new dataset, or puts its rows in the place of an old one's. */
export async function importCsv(input: { name?: unknown; csv?: unknown }, replace?: number): Promise<Dataset> {
  if (typeof input.csv !== "string" || !input.csv.trim()) throw new Error("The file is empty.");
  if (input.csv.includes("\u0000")) throw new Error("This is not a text file. Save the sheet as CSV first.");
  importing += 1;
  try {
    const { columns, rows } = readCsv(input.csv);
    const before = replace === undefined ? null : await one(replace);
    if (before) await fits(before.id, columns);
    const name = (typeof input.name === "string" && input.name.trim().slice(0, 120)) || before?.name || "Uploaded file";
    const id = await getDb().transaction().execute(async (trx) => {
      const values = { name, columns: JSON.stringify(columns), row_count: rows.length, updated_at: new Date() };
      const saved = before
        ? await trx.updateTable("analytics_datasets").set(values).where("id", "=", before.id).returning("id").executeTakeFirstOrThrow()
        : await trx.insertInto("analytics_datasets").values(values).returning("id").executeTakeFirstOrThrow();
      await trx.deleteFrom("analytics_rows").where("dataset_id", "=", saved.id).execute();
      for (let at = 0; at < rows.length; at += 5000) {
        const part = rows.slice(at, at + 5000).map((row) => Object.fromEntries(row.map((cell, i) => [`c${i}`, cell])));
        await sql`insert into analytics_rows (dataset_id, n, data)
          select ${saved.id}::int, ${at}::int + ordinality::int, value from jsonb_array_elements(${JSON.stringify(part)}::jsonb) with ordinality`.execute(trx);
      }
      return saved.id;
    });
    return (await listDatasets()).find((row) => row.id === id)!;
  } finally {
    importing -= 1;
  }
}

/** A new version of a file must still have the columns that its boards draw. */
async function fits(id: number, columns: CsvColumn[]): Promise<void> {
  const boards = await getDb().selectFrom("analytics_boards").selectAll().where("source", "=", "csv").where("table_id", "=", String(id)).execute();
  const type = new Map(columns.map((column) => [column.name, column.type]));
  for (const board of boards) {
    const needs = [[board.measure === COUNT ? null : board.measure, "number"], [board.date_field, "date"], [board.group_field, "text"]] as const;
    for (const [name, wanted] of needs) {
      if (!name) continue;
      const is = type.get(name);
      if (!is) throw new Error(`The new file has no column “${name}”, which the board “${board.name}” needs. Nothing was changed.`);
      if (is !== wanted && !(wanted === "text" && is === "id")) throw new Error(`The column “${name}” of the new file is not a ${wanted} column any more, and the board “${board.name}” needs it. Nothing was changed.`);
    }
  }
}

export async function deleteDataset(id: number): Promise<{ deleted: string }> {
  const row = await one(id);
  const board = await getDb().selectFrom("analytics_boards").select("name").where("source", "=", "csv").where("table_id", "=", String(id)).executeTakeFirst();
  if (board) throw new Error(`The board “${board.name}” uses this file. Delete the board first.`);
  await getDb().deleteFrom("analytics_datasets").where("id", "=", id).execute();
  return { deleted: row.name };
}

export const csv: Source = {
  keep: 0,
  tables: async () => (await listDatasets()).map((row) => ({ id: String(row.id), name: row.name, about: `${row.rows.toLocaleString("en-US")} rows` })),
  fields: async (table) => ({ countable: true, fields: (await one(idOf(table))).columns.map(({ name, type }) => ({ name, label: name, type })) }),
  async load(spec, window) {
    const { id, columns } = await one(idOf(spec.table));
    return readOnly(getDb(), (trx) => loadSql(trx, {
      // "offset 0" keeps the casts below away from the rows of other files.
      from: sql`(select data from analytics_rows where dataset_id = ${id} offset 0) as file`,
      column(name) {
        const i = columns.findIndex((column) => column.name === name);
        const type = columns[i]?.type;
        if (!type) throw new Error(`There is no column ${name} in this file.`);
        const cell = sql`(data->>${sql.lit(`c${i}`)})`;
        if (type === "number") return { kind: "number", expr: sql`${cell}::numeric` };
        return type === "date" ? { kind: "date", expr: sql`${cell}::date` } : { kind: "text", expr: cell };
      },
    }, spec, window));
  },
};
