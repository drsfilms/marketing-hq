// What a board is and what it is drawn from. The page imports these types too.

export type SourceKind = "analytics" | "search" | "postgres" | "csv" | "sample";
export const SOURCE_NAMES: Record<SourceKind, string> = {
  analytics: "Google Analytics", search: "Search Console", postgres: "Database", csv: "CSV file", sample: "Sample data",
};

/** `id` is an identifier: a number that must not be added up. */
export type FieldType = "number" | "date" | "text" | "id";
export interface Field {
  name: string;
  label: string;
  type: FieldType;
  /** A group that adds up only for these measures. */
  only?: string[];
}
export interface Table { id: string; name: string; about?: string }
export interface TableFields { fields: Field[]; /** Rows can be counted, so "*" is a measure. */ countable: boolean }

/** A measure that counts rows instead of adding up a column. */
export const COUNT = "*";

export interface BoardSpec {
  name: string;
  source: SourceKind;
  table: string;
  measure: string;
  date: string | null;
  group: string | null;
}
export interface Board extends BoardSpec { id: number; layout: Layout }

/** A: over time and by group. B: over time. C: by group, no dates. */
export type Layout = "A" | "B" | "C";
export const layoutOf = ({ date, group }: Pick<BoardSpec, "date" | "group">): Layout => (!date ? "C" : group ? "A" : "B");

export interface Day { day: string; value: number }
export interface Group { label: string; value: number }
export interface GroupWeek { label: string; week: string; value: number }
export interface Window { start: string; end: string }

/** What a source answers for one board. `daily` starts at `from`, so that one question covers two windows. */
export interface Loaded { daily: Day[]; groups: Group[]; matrix: GroupWeek[]; total: number | null; latest: string | null }

export interface BoardData {
  board: Omit<Board, "id"> & { id: number | "sample" };
  /** Which table and columns the numbers come from, as a sentence. */
  about: string;
  labels: { measure: string; group: string | null };
  /** The newest day this source has, when it is behind by nature. */
  last: string;
  window: Window | null;
  previous: Window | null;
  daily: Day[];
  prior: Day[];
  groups: Group[];
  matrix: GroupWeek[];
  total: number;
  /** The newest day with rows, when the window has none. */
  latest: string | null;
  loadedAt: string;
  /** The source did not answer; these are the numbers from `loadedAt`. */
  stale: string | null;
}

export interface CsvColumn { name: string; type: FieldType; note?: string }
export interface Dataset { id: number; name: string; columns: CsvColumn[]; rows: number; updated_at: string; boards: string[] }
export interface State {
  boards: Board[];
  google: boolean;
  database: boolean;
  datasets: Dataset[];
}

/** A source: its tables, their columns, and the numbers of one board. */
export interface Source {
  tables(): Promise<Table[]>;
  fields(table: string): Promise<TableFields>;
  /** `from` is the first day of the previous window. `window` is null for a board without dates. */
  load(spec: BoardSpec, window: (Window & { from: string }) | null): Promise<Loaded>;
  /** Minutes an answer is kept. 0 asks every time. */
  keep: number;
  /** Days that the newest numbers lag behind today. */
  lag?: number;
  /** The time zone of its days. */
  zone?: string;
}
