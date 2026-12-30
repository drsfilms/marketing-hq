"use client";

import { addUtcDays, percentChange } from "@app/core/dates";
import type { BoardData } from "@app/core/types";
import { Check, Link2, Pencil, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { AreaChart, BarChart, CalendarHeatmap, ColumnChart, DonutChart, Histogram, LineChart, MatrixHeatmap } from "./charts";
import { DateRange } from "./date-range";
import { compact, donutSlices, longDay, shortLabels, weekdayTotals } from "./format";
import { KpiCard } from "./kpi-card";
import { api, messageOf, Note, type State } from "./shared";

const sum = (rows: { value: number }[]) => rows.reduce((total, row) => total + row.value, 0);

function Panel({ title, about, children }: { title: string; about: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader><CardTitle>{title}</CardTitle><CardDescription>{about}</CardDescription></CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

export function BoardView({ id, start, end, state }: { id: string; start: string | null; end: string | null; state: State }) {
  const [data, setData] = useState<BoardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [again, setAgain] = useState(0);
  const [copied, setCopied] = useState(false);
  const fresh = useRef(false);

  useEffect(() => {
    const stop = new AbortController();
    const query = new URLSearchParams({ ...(start && { start }), ...(end && { end }), ...(fresh.current && { fresh: "1" }) });
    fresh.current = false;
    setLoading(true);
    api<BoardData>("GET", `boards/${encodeURIComponent(id)}?${query}`, undefined, stop.signal).then(
      (next) => { setData(next); setError(null); setLoading(false); },
      (e) => { if (!stop.signal.aborted) { setError(messageOf(e)); setLoading(false); } },
    );
    return () => stop.abort();
  }, [id, start, end, again]);

  const refresh = () => { fresh.current = true; setAgain((n) => n + 1); };
  const copy = async () => {
    if (!data) return;
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set("board", id);
    if (data.window) { url.searchParams.set("start", data.window.start); url.searchParams.set("end", data.window.end); }
    try {
      await navigator.clipboard.writeText(url.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { prompt("Copy this link:", url.href); }
  };

  const name = data?.board.name ?? state.boards.find((board) => String(board.id) === id)?.name ?? "";
  const sample = id === "sample";
  const window = data?.window;
  const last = data?.last;

  return (
    <div className="flex w-full flex-col gap-4">
      {sample ? <Welcome state={state} /> : null}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 break-words text-2xl font-semibold tracking-tight">{name}</h2>
            {sample ? <Badge variant="info">Sample data</Badge> : null}
          </div>
          {data ? <p className="max-w-3xl break-words text-sm text-muted-foreground">{data.about}{data.window ? "" : " There is no date, so there is nothing over time."}</p> : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {window && last ? <DateRange board={id} start={window.start} end={window.end} presets={[7, 30, 90].map((n) => ({ label: `${n} days`, start: addUtcDays(last, 1 - n), end: last }))} /> : null}
          {sample ? null : (
            <div className="flex gap-1">
              <Button variant="ghost" size="icon" onClick={refresh} disabled={loading} aria-label="Ask the source again" title={data ? `Loaded ${new Date(data.loadedAt).toLocaleTimeString()}. Ask the source again.` : "Ask the source again"}><RefreshCw className={loading ? "animate-spin" : ""} /></Button>
              <Button variant="ghost" size="icon" onClick={() => void copy()} disabled={!data} aria-label="Copy a link to this board" title="Copy a link to this board. It opens for people who can sign in here.">{copied ? <Check /> : <Link2 />}</Button>
              <Link href={`?view=edit&board=${id}`} className={cn(buttonVariants({ variant: "ghost", size: "icon" }))} aria-label="Change this board" title="Change this board"><Pencil /></Link>
            </div>
          )}
        </div>
      </div>
      {error ? <Card><CardContent className="space-y-3 pt-4"><Note note={{ ok: false, text: error }} /><Button size="sm" variant="outline" onClick={refresh}>Try again</Button></CardContent></Card> : null}
      {data?.stale && !error ? <Note note={{ ok: false, text: `The source did not answer, so these are the numbers of ${new Date(data.loadedAt).toLocaleString()}. ${data.stale}` }} /> : null}
      {!data && loading ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
      {data && !error ? <div className={cn("flex flex-col gap-4 transition-opacity", loading && "opacity-50")} aria-busy={loading}><Charts id={id} data={data} /></div> : null}
    </div>
  );
}

function Charts({ id, data }: { id: string; data: BoardData }) {
  const { window, previous, daily, prior, total, labels } = data;
  const groups = shortLabels(data.groups);
  const matrix = shortLabels(data.matrix);
  const what = labels.measure;
  const slices = labels.group ? donutSlices(groups, total) : null;
  const byGroup = labels.group ? (
    <Panel title="Share" about={`Top 5 of ${labels.group}, plus everything else`}>
      {slices ? <DonutChart data={slices} label={`${what}: share of each ${labels.group}`} />
        : <p className="py-8 text-sm text-muted-foreground">{groups.some((row) => row.value < 0) || total < 0
          ? "Shares need every group, and the total, to be zero or positive."
          : "The groups overlap: together they are more than the total, so shares would be wrong. The bars show each one."}</p>}
    </Panel>
  ) : null;
  const bars = labels.group ? <Panel title={labels.group} about={`Top 8 by ${what}`}><BarChart data={groups} label={`${what} by ${labels.group}`} /></Panel> : null;

  if (!window || !previous) {
    return (
      <>
        <div className="grid gap-4 md:grid-cols-3"><KpiCard label={what} value={compact(total)} hint="All rows" /></div>
        <div className="grid gap-4 lg:grid-cols-2">{byGroup}{bars}</div>
      </>
    );
  }
  const before = sum(prior);
  const delta = percentChange(total, before);
  const Trend = data.board.layout === "A" ? LineChart : AreaChart;
  return (
    <>
      {daily.length ? null : (
        <Card><CardContent className="flex flex-wrap items-center gap-3 pt-4 text-sm">
          There are no rows in these days.{data.latest ? ` The newest is from ${longDay(data.latest)}.` : ""}
          {data.latest ? <Link className={cn(buttonVariants({ size: "sm", variant: "outline" }))} href={`?board=${id}&start=${addUtcDays(data.latest, -29)}&end=${data.latest}`}>Show the 30 days up to it</Link> : null}
        </CardContent></Card>
      )}
      <div className="grid gap-4 md:grid-cols-3">
        <KpiCard label={what} value={compact(total)} delta={delta} hint={delta ? "from the days before" : "Nothing before to compare with"} series={daily.map((row) => row.value)} />
        <KpiCard label="The days before" value={compact(before)} hint={`${longDay(previous.start)} – ${longDay(previous.end)}`} />
        <KpiCard label="Days with rows" value={String(daily.length)} hint="Days without rows stay blank" />
      </div>
      {daily.length ? <>
      <Panel title="Day by day" about={`${longDay(window.start)} to ${longDay(window.end)}`}><Trend data={daily} label={`${what} by day`} /></Panel>
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Calendar" about="Each cell is one day. Blank cells had no rows."><CalendarHeatmap data={daily} start={window.start} end={window.end} label={`${what} by day, as a calendar`} /></Panel>
        <Panel title="Weekday" about="The same days, added up by weekday"><ColumnChart data={weekdayTotals(daily)} label={`${what} by weekday`} /></Panel>
      </div>
      <div className={cn("grid gap-4", labels.group && "lg:grid-cols-2")}>
        <Panel title="Spread" about="How many days had how much"><Histogram data={daily.map((row) => row.value)} label={`Spread of ${what} per day`} /></Panel>
        {labels.group ? <Panel title={`${labels.group} by week`} about="The top 6, in weeks that start on Monday"><MatrixHeatmap data={matrix} label={`${what} by ${labels.group} and week`} /></Panel> : null}
      </div>
      {labels.group ? <div className="grid gap-4 lg:grid-cols-2">{byGroup}{bars}</div> : null}
      </> : null}
    </>
  );
}

function Welcome({ state }: { state: State }) {
  const ready = state.google || state.database || state.datasets.length > 0;
  return (
    <Card className="border-sky-500/40 bg-sky-500/5">
      <CardContent className="flex flex-col gap-3 pt-4 md:flex-row md:items-center md:justify-between">
        <div className="max-w-2xl text-sm">
          <p className="font-medium">This is a sample board. Its numbers are made up.</p>
          <p className="mt-1 text-muted-foreground">
            {ready ? "Your data is connected. Choose what to add up, and the app draws a board like this one."
              : "Upload a CSV file to start right away, or connect Google Analytics, Search Console or a database."}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {ready ? <Link href="?view=new" className={cn(buttonVariants({ size: "sm" }))}>Make your first board</Link> : <Link href="?view=data" className={cn(buttonVariants({ size: "sm" }))}>Add your data</Link>}
        </div>
      </CardContent>
    </Card>
  );
}
