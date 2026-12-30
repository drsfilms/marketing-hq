import type { CsvColumn, FieldType } from "../types";

// Text of a file → typed columns and rows. Pure: nothing here touches the database.

export const MAX_ROWS = 100_000;
export const MAX_COLUMNS = 60;
export type Cell = string | number | null;

/** Quoted fields, line breaks inside quotes, and comma, semicolon or tab between fields. */
export function parseCsv(text: string): string[][] {
  // Google's exports start with lines of remarks.
  const body = text.replace(/^\uFEFF/, "").replace(/^(?:\s*#[^\n]*\n|\s*\n)+/, "");
  const first = body.slice(0, body.indexOf("\n") < 0 ? undefined : body.indexOf("\n")).replace(/"[^"]*"/g, "");
  const delimiter = [",", ";", "\t"].map((d) => [d, first.split(d).length] as const).sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  const endRow = () => {
    row.push(field);
    field = "";
    if (row.some((cell) => cell.trim())) rows.push(row);
    row = [];
  };
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (body[i + 1] === '"') { field += '"'; i += 1; }
      else quoted = false;
    } else if (c === '"' && !field.trim()) { quoted = true; field = ""; }
    else if (c === delimiter) { row.push(field); field = ""; }
    else if (c === "\n") endRow();
    else if (c !== "\r") field += c;
  }
  if (quoted) throw new Error("The file has a quotation mark that is never closed.");
  if (field || row.length) endRow();
  return rows;
}

const isBlank = (value: string) => value === "" || /^(-|–|n\/?a|null|none|\(not set\))$/i.test(value);

// ---- dates ----
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
type Order = "ymd" | "mdy" | "dmy";

/** One date as [year, month, day] in the order that the text gives, or null. */
function dateParts(value: string): { order: Order | "slash"; parts: [number, number, number] } | null {
  const time = "(?:[T ]\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?\\s*(?:[AP]M)?\\s*(?:Z|UTC|[+-]\\d{2}:?\\d{2})?)?$";
  let m = new RegExp(`^(\\d{4})[-/.](\\d{1,2})[-/.](\\d{1,2})${time}`, "i").exec(value) ?? /^((?:19|20)\d{2})(\d{2})(\d{2})$/.exec(value);
  if (m) return { order: "ymd", parts: [+m[1]!, +m[2]!, +m[3]!] };
  m = new RegExp(`^(\\d{1,2})([-/.])(\\d{1,2})\\2(\\d{4}|\\d{2}),?${time}`, "i").exec(value.replace(/,(?= )/, ""));
  if (m) return { order: m[2] === "." ? "dmy" : "slash", parts: [m[4]!.length === 2 ? 2000 + +m[4]! : +m[4]!, +m[1]!, +m[3]!] };
  m = /^([a-z]{3,9})\.? (\d{1,2}),? (\d{4})$/i.exec(value);
  if (m) return { order: "ymd", parts: [+m[3]!, MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase()) + 1, +m[2]!] };
  m = /^(\d{1,2})[ -]([a-z]{3,9})\.?[ -](\d{4})$/i.exec(value);
  if (m) return { order: "ymd", parts: [+m[3]!, MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1, +m[1]!] };
  return null;
}

function isoDay(year: number, month: number, date: number): string | null {
  const at = new Date(Date.UTC(year, month - 1, date));
  return year >= 1900 && year <= 2100 && at.getUTCMonth() === month - 1 && at.getUTCDate() === date ? at.toISOString().slice(0, 10) : null;
}

/** A moment with a time zone becomes its UTC day; without one, the day is taken as it is written. */
function toDay(value: string, order: Order): string | null {
  if (/T\d.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
    const at = new Date(value);
    if (!Number.isNaN(at.getTime())) return at.toISOString().slice(0, 10);
  }
  const found = dateParts(value);
  if (!found) return null;
  const [year, a, b] = found.parts;
  return found.order === "ymd" || order === "mdy" ? isoDay(year, a, b) : isoDay(year, b, a);
}

function readDates(values: string[]): { read: (value: string) => string | null; note?: string } | null {
  const found = values.map(dateParts);
  if (found.some((x) => !x)) return null;
  // 03/04/2026 can be March or April: a day above 12 anywhere in the column decides.
  const loose = found.filter((x) => x!.order === "slash" || x!.order === "dmy");
  const dots = loose.some((x) => x!.order === "dmy");
  const dayFirst = dots || loose.some((x) => x!.parts[1] > 12);
  const order: Order = dayFirst ? "dmy" : "mdy";
  if (values.some((value) => !toDay(value, order))) return null;
  const sure = !loose.length || dayFirst || loose.some((x) => x!.parts[2] > 12);
  return { read: (value) => toDay(value, order), ...(!sure && { note: "Read as month/day/year. If the day comes first, write the dates as 2026-01-31." }) };
}

// ---- numbers ----
const PLAIN = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;
const COMMAS = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/; // 1,234.5
const POINTS = /^-?(\d{1,3}(\.\d{3})+|\d+)(,\d+)?$/; // 1.234,5
/** $1,234.50 → 1,234.50, and (20) → -20. */
const bare = (value: string) => value.replace(/[\s\u00a0\u202f'’]|[$€£¥₹%]|^(?:US|USD|EUR|GBP|CHF)(?=[\s\d$-])/g, "").replace(/^\((.+)\)$/, "-$1").replace(/^−/, "-").replace(/^\+/, "");

function readNumbers(values: string[]): ((value: string) => number) | null {
  const all = values.map(bare);
  // 02134 is a code, and so is anything longer than a number can hold.
  if (all.some((v) => /^-?0\d/.test(v) || /^\d{16,}$/.test(v))) return null;
  if (all.every((v) => PLAIN.test(v) || COMMAS.test(v))) return (v) => Number(bare(v).replaceAll(",", ""));
  if (all.every((v) => POINTS.test(v))) return (v) => Number(bare(v).replaceAll(".", "").replace(",", "."));
  return null;
}

const isId = (name: string) => /(^|[_\s-])(id|uuid)$/i.test(name) || /[a-z]Id$/.test(name);

/** Decides what a column holds. One value that does not fit makes it text, and the note names it. */
function typeColumn(name: string, values: string[]): { type: FieldType; note?: string; read: (value: string) => Cell } {
  const asText = (value: string): Cell => value || null;
  const filled = values.filter((value) => !isBlank(value));
  if (!filled.length) return { type: "text", note: "Empty", read: asText };
  const numeric = readNumbers(filled);
  const dates = !numeric || filled.every((v) => /^(19|20)\d{6}$/.test(v)) ? readDates(filled) : null; // 20260131 is a date
  if (dates) return { type: "date", read: (v) => (isBlank(v) ? null : dates.read(v)), ...(dates.note && { note: dates.note }) };
  if (numeric) return { type: isId(name) ? "id" : "number", read: (v) => (isBlank(v) ? null : numeric(v)) };
  const odd = filled.filter((v) => !readNumbers([v]) && !readDates([v]));
  const note = odd.length && odd.length <= filled.length / 10 ? `Text because of “${odd[0]!.slice(0, 40)}”` : undefined;
  return { type: isId(name) ? "id" : "text", read: asText, ...(note && { note }) };
}

export function readCsv(text: string): { columns: CsvColumn[]; rows: Cell[][] } {
  const [head, ...body] = parseCsv(text);
  if (!head || !body.length) throw new Error("The file needs a first row with the names of the columns, and rows below it.");
  if (head.length > MAX_COLUMNS) throw new Error(`The file has ${head.length} columns. ${MAX_COLUMNS} is the most.`);
  if (body.length > MAX_ROWS) throw new Error(`The file has ${body.length.toLocaleString("en-US")} rows. ${MAX_ROWS.toLocaleString("en-US")} is the most.`);
  const wrong = body.findIndex((row) => row.length > head.length && row.slice(head.length).some((cell) => cell.trim()));
  if (wrong >= 0) throw new Error(`Row ${wrong + 2} has more fields than the first row has names.`);
  const names: string[] = [];
  for (const [i, raw] of head.entries()) {
    const base = raw.trim().slice(0, 100) || `Column ${i + 1}`;
    let name = base;
    for (let n = 2; names.includes(name); n += 1) name = `${base} (${n})`;
    names.push(name);
  }
  const typed = names.map((name, i) => typeColumn(name, body.map((row) => (row[i] ?? "").trim())));
  return {
    columns: names.map((name, i) => ({ name, type: typed[i]!.type, ...(typed[i]!.note && { note: typed[i]!.note }) })),
    rows: body.map((row) => typed.map(({ read }, i) => read((row[i] ?? "").trim()))),
  };
}
