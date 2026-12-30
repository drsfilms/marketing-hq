import { addUtcDays, inclusiveDays, monday, utcToday } from "../dates";
import type { BoardSpec, Day, Field, GroupWeek, Source } from "../types";

// Made-up numbers, so that an empty app shows what a board looks like. Nobody's data, and the same on every visit.

export const SAMPLE: BoardSpec = { name: "Website sessions", source: "sample", table: "sample", measure: "sessions", date: "date", group: "channel" };

const CHANNELS = [["Organic search", 0.38], ["Direct", 0.22], ["Paid search", 0.16], ["Email", 0.1], ["Referral", 0.08], ["Social", 0.06]] as const;
const FIELDS: Field[] = [{ name: "sessions", label: "Sessions", type: "number" }, { name: "date", label: "Date", type: "date" }, { name: "channel", label: "Channel", type: "text" }];

/** 0 to 1, always the same for the same day and channel. */
function noise(seed: number): number {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

function sessions(day: string, channel: number): number {
  const n = inclusiveDays("2020-01-01", day);
  const weekday = [1.08, 1.12, 1.1, 1, 0.7, 0.72, 1.06][n % 7] ?? 1; // Tuesday first: day 1 was a Wednesday
  const growth = 1 + 0.12 * Math.sin(n / 40) + ((n % 365) / 365) * 0.25;
  const mail = CHANNELS[channel]?.[0] === "Email" && n % 14 === 2 ? 3.2 : 1;
  return Math.round(1400 * (CHANNELS[channel]?.[1] ?? 0) * weekday * growth * mail * (0.85 + noise(n * 7 + channel) * 0.3));
}

export const sample: Source = {
  keep: 0,
  tables: async () => [{ id: "sample", name: "Sample data" }],
  fields: async () => ({ countable: false, fields: FIELDS }),
  async load(_spec, window) {
    if (!window) throw new Error("The sample board has dates.");
    const last = window.end < utcToday() ? window.end : utcToday();
    const daily: Day[] = [];
    const cells = new Map<string, GroupWeek>();
    const totals = CHANNELS.map(([label]) => ({ label: label as string, value: 0 }));
    for (let day = window.from; day <= last; day = addUtcDays(day, 1)) {
      let sum = 0;
      CHANNELS.forEach(([label], i) => {
        const value = sessions(day, i);
        sum += value;
        if (day < window.start) return;
        totals[i]!.value += value;
        const week = monday(day);
        const cell = cells.get(`${label}${week}`) ?? { label, week, value: 0 };
        cell.value += value;
        cells.set(`${label}${week}`, cell);
      });
      daily.push({ day, value: sum });
    }
    return { daily, groups: totals.sort((a, b) => b.value - a.value), matrix: [...cells.values()], total: null, latest: null };
  },
};
