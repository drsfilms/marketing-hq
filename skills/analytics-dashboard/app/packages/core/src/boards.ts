import { connected } from "@app/client/google";
import { z } from "zod";
import { cached } from "./cache";
import { addUtcDays, priorWindow, readWindow, utcToday } from "./dates";
import { getDb } from "./db/index";
import { csv, Gone, listDatasets } from "./sources/datasets";
import { analytics, search } from "./sources/google";
import { databaseConnected, postgres } from "./sources/postgres";
import { SAMPLE, sample } from "./sources/sample";
import { COUNT, layoutOf, SOURCE_NAMES, type Board, type BoardData, type BoardSpec, type Source, type SourceKind, type State } from "./types";

const SOURCES: Record<SourceKind, Source> = { analytics, search, postgres, csv, sample };

/** One of the sources that a person can choose. */
export function sourceOf(kind: string): Source {
  if (!Object.hasOwn(SOURCES, kind) || kind === "sample") throw new Gone("There is no such source.");
  return SOURCES[kind as SourceKind];
}

const name = (what: string) => z.string(`Choose ${what}.`).trim().min(1, `Choose ${what}.`).max(500);
const optional = z.string().trim().max(500).nullish().transform((value) => value || null);
const input = z.object({
  name: z.string().trim().max(120, "The name is too long.").nullish(), source: z.enum(["analytics", "search", "postgres", "csv"], "Choose where the numbers are."),
  table: name("a table"), measure: name("what to add up"), date: optional, group: optional,
});

/** Checks a board against what its source has now, and says in words what it shows. */
async function check(spec: BoardSpec) {
  const source = SOURCES[spec.source];
  const { fields, countable } = await source.fields(spec.table);
  const of = (field: string, types: string[], what: string) => {
    const found = fields.find((f) => f.name === field);
    if (!found) throw new Error(`There is no column “${field}” in this table any more.`);
    if (!types.includes(found.type)) throw new Error(`“${found.label}” cannot be ${what}.`);
    return found;
  };
  if (spec.measure === COUNT && !countable) throw new Error("Rows cannot be counted here. Choose a measure.");
  const measure = spec.measure === COUNT ? null : of(spec.measure, ["number"], "added up");
  const date = spec.date ? of(spec.date, ["date"], "the date") : null;
  const group = spec.group ? of(spec.group, ["text", "id"], "the group") : null;
  if (!date && !countable) throw new Error("This source needs its date.");
  if (!date && !group) throw new Error("Choose a date column, a group, or both.");
  if (group?.only && measure && !group.only.includes(measure.name)) throw new Error(`${measure.label} cannot be added up by ${group.label.toLowerCase()}: one of them is on several.`);
  return { source, measure: measure?.label ?? "Rows", date: date?.label ?? null, group: group?.label ?? null };
}

async function tableName(spec: BoardSpec): Promise<string> {
  if (spec.source === "postgres") return spec.table;
  if (spec.source === "sample") return "made-up numbers";
  if (spec.source === "search") return spec.table.replace(/^sc-domain:/, "");
  return (await cached(["tables", spec.source, spec.table], spec.source === "csv" ? 0 : 720, false,
    async () => (await SOURCES[spec.source].tables()).find((table) => table.id === spec.table)?.name ?? spec.table)).value;
}

type Row = { id: number; name: string; source: SourceKind; table_id: string; measure: string; date_field: string | null; group_field: string | null };
const toBoard = (row: Row): Board => {
  const spec = { name: row.name, source: row.source, table: row.table_id, measure: row.measure, date: row.date_field, group: row.group_field };
  return { id: row.id, ...spec, layout: layoutOf(spec) };
};

export async function state(): Promise<State> {
  const [boards, datasets] = await Promise.all([getDb().selectFrom("analytics_boards").selectAll().orderBy("id").execute(), listDatasets()]);
  return { boards: boards.map(toBoard), google: connected(), database: databaseConnected(), datasets };
}

async function getBoard(id: number): Promise<Board> {
  const row = await getDb().selectFrom("analytics_boards").selectAll().where("id", "=", id).executeTakeFirst();
  if (!row) throw new Gone("There is no such board. It may have been deleted.");
  return toBoard(row);
}

export async function saveBoard(body: unknown, id?: number): Promise<Board> {
  const parsed = input.safeParse(body);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "The board is not complete.");
  const spec = { ...parsed.data, name: parsed.data.name ?? "" };
  if (id !== undefined) await getBoard(id);
  const { measure, group } = await check(spec);
  const values = {
    name: spec.name || `${measure.charAt(0).toUpperCase()}${measure.slice(1)}${group ? ` by ${group.toLowerCase()}` : ""}`,
    source: spec.source, table_id: spec.table, measure: spec.measure, date_field: spec.date, group_field: spec.group,
  };
  const db = getDb();
  return toBoard(id === undefined
    ? await db.insertInto("analytics_boards").values(values).returningAll().executeTakeFirstOrThrow()
    : await db.updateTable("analytics_boards").set(values).where("id", "=", id).returningAll().executeTakeFirstOrThrow());
}

export async function deleteBoard(id: number): Promise<{ deleted: string }> {
  const { name } = await getBoard(id);
  await getDb().deleteFrom("analytics_boards").where("id", "=", id).execute();
  return { deleted: name };
}

/** The numbers of one board for some days. */
export async function readBoard(id: number | "sample", asked: { start?: string; end?: string; fresh?: boolean }): Promise<BoardData> {
  const board = id === "sample" ? { id, ...SAMPLE, layout: layoutOf(SAMPLE) } : await getBoard(id);
  const last = addUtcDays(utcToday(), -(SOURCES[board.source].lag ?? 0));
  const window = board.date ? readWindow(asked.start, asked.end, last) : null;
  const previous = window && priorWindow(window.start, window.end);
  const { source, table, measure, date, group } = board;
  const kept = await cached([source, table, measure, date, group, window], SOURCES[source].keep, asked.fresh === true, async () => {
    const labels = await check(board);
    return { labels, loaded: await SOURCES[source].load(board, window && previous && { ...window, from: previous.start }) };
  });
  const { labels, loaded } = kept.value;
  const daily = window ? loaded.daily.filter((row) => row.day >= window.start && row.day <= window.end) : [];
  const where = source === "sample" ? "made-up numbers" : `${await tableName(board)} (${SOURCE_NAMES[source]})`;
  const about = [
    measure === COUNT ? `Number of rows in ${where}` : `Sum of ${labels.measure} in ${where}`,
    labels.date && `by ${labels.date}${SOURCES[source].zone ? ` (${SOURCES[source].zone})` : ""}`,
    labels.group && `grouped by ${labels.group}`,
  ].filter(Boolean).join(", ");
  return {
    board, about: `${about}.`, labels: { measure: labels.measure, group: labels.group }, last, window, previous, daily,
    prior: window ? loaded.daily.filter((row) => row.day < window.start) : [],
    groups: loaded.groups, matrix: loaded.matrix,
    total: loaded.total ?? daily.reduce((sum, row) => sum + row.value, 0),
    latest: loaded.latest, loadedAt: kept.at, stale: kept.problem,
  };
}
