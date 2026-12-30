"use client";

import type { state, keywordPage } from "@app/core/api";
import type { listChanges } from "@app/core/google-ads/changes";
import { CircleAlert, CircleCheck, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { Button, type ButtonProps } from "@/components/ui/button";

type Wire<T> = T extends Date ? string : T extends object ? { [K in keyof T]: Wire<T[K]> } : T;
export type State = Wire<Awaited<ReturnType<typeof state>>>;
export type Change = Wire<Awaited<ReturnType<typeof listChanges>>>[number];
export type List = Awaited<ReturnType<typeof keywordPage>>;
export type Props = { state: State; reload: () => Promise<void> };
export type Run = State["runs"][number] & { events: { stage: string; detail: string }[] };

export function Table({ headers, rows }: { headers: string[]; rows: ReactNode[][] }) {
  return rows.length ? <div className="overflow-x-auto"><table className="w-full text-left text-sm tabular-nums">
    <thead className="text-muted-foreground"><tr>{headers.map((h) => <th key={h} className="whitespace-nowrap py-2 pr-4 font-medium">{h}</th>)}</tr></thead>
    <tbody>{rows.map((row, i) => <tr key={i} className="border-t">{row.map((cell, j) =>
      <td key={j} className="max-w-xs break-words py-2 pr-4 align-top">{cell}</td>)}</tr>)}</tbody>
  </table></div> : <p className="text-sm text-muted-foreground">No rows yet.</p>;
}

export const money = (state: State) => (value: number | null | undefined) => value == null ? "—" :
  value.toLocaleString("en-US", { style: "currency", currency: state.sync.account?.currency || "USD", maximumFractionDigits: 2 });

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/${path}`, { method, headers: { "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  const text = await response.text();
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`The app answered ${response.status}. Reload the page and try again.`); }
  if (!response.ok) throw new Error(data.error || `The app answered ${response.status}.`);
  return data as T;
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const usd = (n: number): string => (n > 0 && n < 0.01 ? "under $0.01" : `$${n.toFixed(2)}`);
export const when = (value: string | null): string => {
  const date = new Date(value ?? "");
  if (Number.isNaN(date.getTime())) return "";
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(undefined, today ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

/** One action at a time: what it says while it runs, and what came of it. */
export function useAction(after?: () => unknown) {
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const act = useCallback(async (name: string, work: () => Promise<string | void>) => {
    setBusy(name);
    setNote(null);
    try {
      const text = await work();
      if (text) setNote({ ok: true, text });
    } catch (error) {
      setNote({ ok: false, text: messageOf(error) });
    } finally {
      setBusy(null);
      await after?.();
    }
  }, [after]);
  return { busy, note, setNote, act };
}

export function Note({ note }: { note: { ok: boolean; text: string } | null }) {
  if (!note) return null;
  return (
    <p role={note.ok ? "status" : "alert"} className={`flex items-start gap-2 break-words text-sm ${note.ok ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"}`}>
      {note.ok ? <CircleCheck className="mt-0.5 size-4 shrink-0" /> : <CircleAlert className="mt-0.5 size-4 shrink-0" />}
      <span className="min-w-0">{note.text}</span>
    </p>
  );
}

/** Asks for a second press before something that people outside see, or that cannot be undone. */
export function ConfirmButton({ question, onConfirm, children, ...props }: ButtonProps & { question: string; onConfirm: () => void }) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const timer = setTimeout(() => setAsking(false), 6000);
    return () => clearTimeout(timer);
  }, [asking]);
  return (
    <Button {...props} variant={asking ? "destructive" : props.variant} onClick={() => { if (asking) onConfirm(); setAsking(!asking); }}>
      {asking ? question : children}
    </Button>
  );
}

/** Follows a run until it is over. */
export function useRun(id: number | null, onEnd?: () => unknown): Run | null {
  const [run, setRun] = useState<Run | null>(null);
  const end = useRef(onEnd);
  end.current = onEnd;
  useEffect(() => {
    setRun(null);
    if (id === null) return;
    let stop = false;
    const look = async () => {
      let next: Run | null = null;
      try { next = await api<Run>("GET", `runs/${id}`); } catch { /* a restart or a lost connection: look again */ }
      if (stop) return;
      if (next) setRun(next);
      if (next && next.status !== "running") return void end.current?.();
      setTimeout(look, 2500);
    };
    void look();
    return () => { stop = true; };
  }, [id]);
  return run;
}

export function RunLog({ run }: { run: Run }) {
  return (
    <div className="space-y-2 text-sm" aria-live="polite">
      <ol className="space-y-1">
        {run.events.map((event, i) => (
          <li key={i} className="grid gap-1 border-b py-2 sm:grid-cols-[11rem_1fr]"><span className="break-words text-muted-foreground" title={event.stage}>{event.stage}</span><pre className="max-h-56 min-w-0 overflow-auto whitespace-pre-wrap break-all text-xs">{event.detail}</pre></li>
        ))}
      </ol>
      {run.status === "running" ? <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" />Working. You can close this page.</p> : null}
      {run.error ? <Note note={{ ok: false, text: run.error }} /> : null}
      <p className="text-xs text-muted-foreground">Cost ${run.usd.toFixed(5)}</p>
    </div>
  );
}

export function Section({ title, about, actions, children }: { title: string; about?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-lg border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-2xl"><h2 className="font-semibold">{title}</h2>{about ? <p className="mt-1 text-sm text-muted-foreground">{about}</p> : null}</div>
        {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}
