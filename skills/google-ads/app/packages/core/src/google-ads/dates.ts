export function asDateString(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  return null;
}

// A timestamp without an offset is UTC.
export function parseDataTimestamp(value: unknown): Date | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const parsed = new Date(ms);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (raw === "") return null;
  const spaced = raw.includes("T") ? raw : raw.replace(" ", "T");
  const iso =
    /Z$/i.test(spaced) || /[+-]\d{2}:?\d{2}$/.test(spaced)
      ? spaced
      : `${spaced}Z`;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Same bar as the Overview stale banner and write-tool refuse. */
export const DATA_STALE_HOURS = 12;

export function isDataStale(lagHours: number | null): boolean {
  return lagHours != null && lagHours > DATA_STALE_HOURS;
}

export function localDay(timeZone: string, now = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function shift(day: string, days: number) {
  return new Date(Date.parse(day) + days * 86400000).toISOString().slice(0, 10);
}

// The first instant of the following day, including days with a clock change.
function midnight(day: string, zone: string) {
  const date = shift(day, 1);
  const format = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
  let low = Date.parse(date) - 86400000, high = low + 172800000;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (format.format(mid) < date) low = mid;
    else high = mid;
  }
  return high;
}

// Allow one day of reporting delay. A recent sync cannot hide old stats.
export function computeDataLagHours(input: {
  asOfDate: string | null;
  lastSynced?: unknown;
  nowMs?: number;
  zone?: string;
}): number | null {
  const nowMs = input.nowMs ?? Date.now();
  const synced = parseDataTimestamp(input.lastSynced);
  const syncLag = synced ? (nowMs - synced.getTime()) / 3_600_000 : null;
  const endOfDay = input.asOfDate
    ? midnight(input.asOfDate, input.zone ?? "UTC")
    : Number.NaN;
  const dataLag = Number.isNaN(endOfDay)
    ? null
    : (nowMs - endOfDay) / 3_600_000;

  if (syncLag == null) {
    return dataLag == null ? null : Math.max(0, dataLag - 24);
  }
  if (dataLag == null) return Math.max(0, syncLag);
  return Math.max(0, syncLag, dataLag - 24);
}

