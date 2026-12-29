"use client";

import { ArrowLeft, Loader2, RefreshCw, Save, Send } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { api, ConfirmButton, messageOf, Note, useAction, when, type CampaignRow } from "./shared";

interface ThreadRow { threadId: string; lead: string; subject: string; preview: string; timestamp: string | null; unread: boolean; needs: string | null }
interface Message { id: string; inbound: boolean; from: string; eaccount: string; subject: string; body: string; partial: boolean; timestamp: string }
interface Activity { id: string; outcome: string; body: string | null; note: string | null; at: string; by: "person" | "agent" }
interface Thread { messages: Message[]; activity: Activity[]; status: string; replies: number; draft: string }

const NEEDS: Record<string, [string, BadgeProps["variant"]]> = {
  draft: ["Draft ready", "info"], escalated: ["Needs you", "warning"], failed: ["Failed", "destructive"], unknown: ["Sent or not?", "destructive"],
};
const DID: Record<string, string> = {
  draft: "wrote a draft", escalated: "left it to a person", failed: "could not answer", unknown: "may have sent this", ignored: "left it alone", skipped: "did not answer", sent: "sent an answer", sending: "is sending", claimed: "is working on it",
};
const STATUS: Record<string, string> = {
  escalated: "The agent stays quiet here and waits for you.", person: "This thread is yours. The agent stays quiet.", declined: "They said no. The agent stays quiet.", closed: "They agreed. The agent still answers questions.",
};

export function InboxTab({ campaign, at, thread, reload }: { campaign: CampaignRow; at: string; thread: string | null; reload: () => Promise<void> }) {
  const [threads, setThreads] = useState<ThreadRow[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const path = `campaigns/${encodeURIComponent(campaign.id)}/threads`;
  const load = useCallback(async (after?: string) => {
    setLoading(true);
    try {
      const page = await api<{ threads: ThreadRow[]; next: string | null }>("GET", `${path}${after ? `?after=${encodeURIComponent(after)}` : ""}`);
      setThreads((old) => (after && old ? [...old, ...page.threads.filter((t) => !old.some((o) => o.threadId === t.threadId))] : page.threads));
      setNext(page.next);
      setProblem(null);
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setLoading(false);
    }
  }, [path]);
  // Again when a check has found something or somebody has dealt with a thread.
  useEffect(() => { void load(); }, [load, campaign.needsYou]);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 md:grid-cols-[20rem_minmax(0,1fr)]">
      <section className={`min-w-0 rounded-lg border bg-card ${thread ? "hidden md:block" : ""}`} aria-label="Threads">
        <div className="flex items-center justify-between border-b p-3">
          <h3 className="text-sm font-semibold">Replies</h3>
          <Button size="sm" variant="ghost" disabled={loading} onClick={() => load()}>{loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}Reload</Button>
        </div>
        {problem ? <div className="p-3"><Note note={{ ok: false, text: problem }} /></div> : null}
        {threads?.length === 0 ? <p className="p-3 text-sm text-muted-foreground">Nobody has replied yet.</p> : null}
        <ul className="max-h-[70vh] divide-y overflow-y-auto">
          {threads?.map((t) => (
            <li key={t.threadId}>
              <a href={`${at}/inbox/${encodeURIComponent(t.threadId)}`} aria-current={t.threadId === thread ? "true" : undefined} className={`block p-3 ${t.threadId === thread ? "bg-accent" : "hover:bg-accent/50"}`}>
                <span className="flex items-baseline justify-between gap-2"><span className={`truncate text-sm ${t.unread ? "font-semibold" : ""}`}>{t.lead}</span><span className="shrink-0 text-xs text-muted-foreground">{when(t.timestamp)}</span></span>
                <span className="mt-0.5 block truncate text-xs">{t.subject}</span>
                <span className="mt-0.5 line-clamp-2 break-words text-xs text-muted-foreground">{t.preview}</span>
                {t.needs ? <Badge className="mt-1.5" variant={NEEDS[t.needs]?.[1]}>{NEEDS[t.needs]?.[0] ?? t.needs}</Badge> : null}
              </a>
            </li>
          ))}
        </ul>
        {next ? <div className="border-t p-2"><Button className="w-full" size="sm" variant="ghost" disabled={loading} onClick={() => load(next)}>Older replies</Button></div> : null}
      </section>
      {thread ? <ThreadView key={thread} path={`${path}/${encodeURIComponent(thread)}`} back={`${at}/inbox`} reload={async () => { await Promise.all([reload(), load()]); }} />
        : <p className="hidden rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground md:block">Choose a thread to read and answer it.</p>}
    </div>
  );
}

function ThreadView({ path, back, reload }: { path: string; back: string; reload: () => Promise<void> }) {
  const [thread, setThread] = useState<Thread | null>(null);
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(async (keepText = false) => {
    try {
      const next = await api<Thread>("GET", path);
      setThread(next);
      if (!keepText) setText(next.draft);
      setProblem(null);
    } catch (e) {
      setProblem(messageOf(e));
    }
  }, [path]);
  useEffect(() => { void load(); }, [load]);
  const { busy, note, act } = useAction();
  if (!thread) return problem ? <Note note={{ ok: false, text: problem }} /> : <p className="text-sm text-muted-foreground">Loading…</p>;

  const mine = ["escalated", "person", "declined"].includes(thread.status);
  const from = thread.messages.filter((m) => m.inbound).at(-1)?.eaccount;
  const write = (what: "draft" | "send") => act(what, async () => {
    try {
      await api("POST", `${path}/${what}`, { body: text });
    } catch (e) {
      await load(true); // the text stays in the box
      throw e;
    }
    await load();
    await reload();
    return what === "send" ? "Sent." : "Saved here. Nothing was sent.";
  });
  const hand = (status: "open" | "person") => act(status, async () => { await api("PUT", path, { status }); await load(true); await reload(); });
  // Messages and what the agent did, in the order it happened. What was sent is a message already.
  const items = [...thread.messages.map((m) => ({ at: m.timestamp, m, a: null })), ...thread.activity.filter((a) => !["sent", "settled"].includes(a.outcome) && !(a.outcome === "draft" && a.by === "person")).map((a) => ({ at: a.at, m: null, a }))]
    .sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  return (
    <section className="min-w-0 rounded-lg border bg-card" aria-label="Thread">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
        <div className="min-w-0 flex-1 basis-60">
          <a href={back} className="mb-1 inline-flex items-center gap-1 text-sm text-muted-foreground md:hidden"><ArrowLeft className="size-4" />Replies</a>
          <h3 className="break-words text-sm font-semibold">{thread.messages.at(-1)?.subject || "(no subject)"}</h3>
          {STATUS[thread.status] ? <p className="text-xs text-muted-foreground">{STATUS[thread.status]}</p> : null}
        </div>
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => hand(mine ? "open" : "person")}>{mine ? "Give it to the agent" : "I take this one"}</Button>
      </div>
      <ol className="max-h-[60vh] space-y-3 overflow-y-auto p-3">
        {items.map(({ m, a }) => m ? (
          <li key={m.id} className={`rounded-md border p-3 text-sm ${m.inbound ? "bg-muted/50" : "border-emerald-500/30 bg-emerald-500/5 sm:ml-8"}`}>
            <p className="mb-1 flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground"><span className="min-w-0 break-all">{m.inbound ? m.from : `You, from ${m.eaccount}`}</span><span>{when(m.timestamp)}</span></p>
            <p className="whitespace-pre-wrap break-words leading-relaxed">{m.body || "(empty)"}{m.partial ? " …" : ""}</p>
          </li>
        ) : a ? (
          <li key={a.id} className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
            <p className="flex flex-wrap justify-between gap-x-3 text-xs"><span>{a.by === "person" ? "You" : "The agent"} {DID[a.outcome] ?? a.outcome}</span><span>{when(a.at)}</span></p>
            {a.note ? <p className="mt-1 break-words">{a.note}</p> : null}
            {a.body && a.outcome !== "draft" ? <p className="mt-1 whitespace-pre-wrap break-words">{a.body}</p> : null}
          </li>
        ) : null)}
      </ol>
      <div className="space-y-2 border-t p-3">
        {from ? (
          <>
            <Textarea aria-label="Your answer" rows={7} value={text} onChange={(e) => setText(e.target.value)} placeholder="Write an answer" />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 break-all text-xs text-muted-foreground">Goes out from {from}</p>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={!text.trim() || text === thread.draft || busy !== null} onClick={() => write("draft")}><Save />Save draft</Button>
                <ConfirmButton size="sm" disabled={!text.trim() || busy !== null} question="Send it now?" onConfirm={() => write("send")}>{busy === "send" ? <Loader2 className="animate-spin" /> : <Send />}Send</ConfirmButton>
              </div>
            </div>
          </>
        ) : <p className="text-sm text-muted-foreground">There is nothing from the lead to answer yet.</p>}
        <Note note={note} />
      </div>
    </section>
  );
}
