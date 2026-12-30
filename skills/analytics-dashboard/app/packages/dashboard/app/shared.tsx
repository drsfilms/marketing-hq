"use client";

import type { State } from "@app/core/types";
import { CircleAlert, CircleCheck } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";

import { Button, type ButtonProps } from "@/components/ui/button";

export type { State };

export async function api<T = any>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/${path}`, { method, headers: { "content-type": "application/json" }, ...(signal && { signal }), ...(body !== undefined && { body: JSON.stringify(body) }) });
  const text = await response.text();
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`The app answered ${response.status}. Reload the page and try again.`); }
  if (!response.ok) throw new Error(data.error || `The app answered ${response.status}.`);
  return data as T;
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** One action at a time: what it says while it runs, and what came of it. */
export function useAction() {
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
    }
  }, []);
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

/** Asks for a second press before something that cannot be undone. */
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

export function Section({ title, about, actions, children }: { title: string; about?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="min-w-0 rounded-lg border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-52"><h2 className="font-semibold">{title}</h2>{about ? <p className="mt-1 text-sm text-muted-foreground">{about}</p> : null}</div>
        {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}
