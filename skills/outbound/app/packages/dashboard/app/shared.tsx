"use client";

import type { Campaign } from "@app/core/outbound/campaigns";
import type { ReplyMode } from "@app/core/outbound/playbook";
import { CircleAlert, CircleCheck, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import type { BadgeProps } from "@/components/ui/badge";
import { Button, type ButtonProps } from "@/components/ui/button";

export interface CampaignRow extends Omit<Campaign, "playbook" | "since" | "lastCheckedAt"> { lastCheckedAt: string | null; ready: boolean; needsYou: number }
export interface CheckResult { handled: number; sent: number; drafts: number; escalated: number; failed: number; problems: string[]; note: string | null }
export interface RunRow { id: number; kind: "check" | "test"; label: string; status: string; usd: number; error: string | null; result: any; created_at: string; updated_at: string }
export interface Run extends RunRow { events: { stage: string; detail: string }[] }
export interface State {
  connected: boolean; campaigns: CampaignRow[]; runs: RunRow[];
  spent: { usd24h: number; usd30d: number; running: number; limit24h: number };
}

export const MODES: Record<ReplyMode, { label: string; variant: BadgeProps["variant"]; about: string }> = {
  off: { label: "Off", variant: "secondary", about: "Nothing is read and nothing is written." },
  draft: { label: "Drafts", variant: "info", about: "The agent writes answers. They wait here until you send them." },
  send: { label: "Auto-send", variant: "success", about: "The agent sends its answers by itself, from the inbox that got the mail." },
};
/** What a check came to, in a few words. */
export function outcome({ handled, sent, drafts, escalated, failed, problems, note }: CheckResult): string {
  const parts = [[sent, "sent"], [drafts, drafts === 1 ? "draft" : "drafts"], [escalated, "for you"], [failed, "failed"]].filter(([n]) => n).map(([n, what]) => `${n} ${what}`);
  return [parts.length ? `${parts.join(", ")}.` : handled ? "Nothing needed an answer." : problems.length ? "" : "No new replies.", ...problems, note].filter(Boolean).join(" ");
}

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
          <li key={i} className="flex gap-2 break-words"><span className="w-24 shrink-0 truncate text-muted-foreground" title={event.stage}>{event.stage}</span><span className="min-w-0">{event.detail}</span></li>
        ))}
      </ol>
      {run.status === "running" ? <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" />Working. You can close this page.</p> : null}
      {run.error ? <Note note={{ ok: false, text: run.error }} /> : null}
      <p className="text-xs text-muted-foreground">Cost: {usd(run.usd)}</p>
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
