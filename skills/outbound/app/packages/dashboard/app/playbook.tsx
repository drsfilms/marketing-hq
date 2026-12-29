"use client";

import type { AgentDecision, ThreadMessage } from "@app/core/outbound/agent";
import { PLAYBOOK_INCOMPLETE_MARKER } from "@app/core/outbound/playbook";
import { FlaskConical, Loader2, RotateCcw, Save } from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, messageOf, Note, Section, usd, useAction, useRun } from "./shared";

export function PlaybookTab({ id, reload }: { id: string; reload: () => Promise<void> }) {
  const [saved, setSaved] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const { busy, note, act } = useAction(reload);
  const path = `campaigns/${encodeURIComponent(id)}`;
  useEffect(() => { api<{ playbook: string }>("GET", path).then((c) => { setSaved(c.playbook); setText(c.playbook); }, (e) => setProblem(messageOf(e))); }, [path]);
  if (saved === null) return problem ? <Note note={{ ok: false, text: problem }} /> : <p className="text-sm text-muted-foreground">Loading…</p>;
  return (
    <div className="space-y-5">
      <Section title="Playbook" about="All the agent knows: the offer, the limits, the tone, and when it must leave a thread to you. It never makes up what is not here.">
        {text.includes(PLAYBOOK_INCOMPLETE_MARKER) ? <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">This is still the starter. Fill it in and delete the line with “{PLAYBOOK_INCOMPLETE_MARKER}”. Until then you can only test it.</p> : null}
        <Textarea aria-label="Playbook" className="font-mono text-xs leading-relaxed" rows={20} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button size="sm" disabled={busy !== null || text === saved} onClick={() => act("save", async () => { setSaved((await api("PUT", path, { playbook: text })).playbook); return "Saved."; })}><Save />Save</Button>
          {text !== saved ? <span className="text-sm text-muted-foreground">Not saved yet</span> : null}
          <Note note={note} />
        </div>
      </Section>
      <Test playbook={text} reload={reload} />
    </div>
  );
}

function Test({ playbook, reload }: { playbook: string; reload: () => Promise<void> }) {
  const [from, setFrom] = useState("prospect@example.com");
  const [subject, setSubject] = useState("Re: quick question");
  const [message, setMessage] = useState("");
  const [thread, setThread] = useState<ThreadMessage[]>([]);
  const [runId, setRunId] = useState<number | null>(null);
  const { busy, note, act } = useAction();
  const run = useRun(runId, reload);
  const testing = runId !== null && (run === null || run.status === "running");
  const result = run?.result as { decision: AgentDecision; thread: ThreadMessage[] } | null | undefined;
  useEffect(() => { if (result) { setThread(result.thread); setMessage(""); } }, [result]);
  return (
    <Section title="Test it" about="Write what a lead could answer. The agent uses the text above, saved or not. Nothing is sent. A test costs about $0.01 to $0.02.">
      {thread.length ? (
        <ol className="mb-4 space-y-3">
          {thread.map((m, i) => (
            <li key={i} className={`rounded-md border p-3 text-sm ${m.direction === "inbound" ? "bg-muted/50" : "border-emerald-500/30 bg-emerald-500/5 sm:ml-8"}`}>
              <p className="mb-1 break-all text-xs text-muted-foreground">{m.direction === "inbound" ? m.from : "The agent"}</p>
              <p className="whitespace-pre-wrap break-words leading-relaxed">{m.body}</p>
            </li>
          ))}
        </ol>
      ) : null}
      {result && result.decision.action !== "reply" ? (
        <div className="mb-4 rounded-md border border-dashed p-3 text-sm">
          <Badge variant={result.decision.action === "escalate" ? "warning" : "secondary"}>{result.decision.action === "escalate" ? "It would leave this to you" : "It would not answer"}</Badge>
          <p className="mt-2 break-words">{result.decision.escalation_reason || result.decision.reasoning}</p>
        </div>
      ) : null}
      {run?.error ? <div className="mb-4"><Note note={{ ok: false, text: run.error }} /></div> : null}
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void act("test", async () => { setRunId((await api("POST", "test", { playbook, history: thread, from, subject, message })).run); }); }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-sm font-medium"><span>From</span><Input value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="space-y-1 text-sm font-medium"><span>Subject</span><Input value={subject} onChange={(e) => setSubject(e.target.value)} /></label>
        </div>
        <label className="block space-y-1 text-sm font-medium"><span>Their message</span><Textarea rows={4} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="What does it cost, and is there a contract?" /></label>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" size="sm" disabled={!message.trim() || !playbook.trim() || testing || busy !== null}>{testing ? <Loader2 className="animate-spin" /> : <FlaskConical />}{testing ? "The agent is thinking" : "Ask the agent"}</Button>
          {thread.length ? <Button type="button" size="sm" variant="outline" disabled={testing} onClick={() => { setThread([]); setRunId(null); }}><RotateCcw />Start over</Button> : null}
          {run && !testing ? <span className="text-xs text-muted-foreground">Cost: {usd(run.usd)}</span> : null}
        </div>
        <Note note={note} />
      </form>
    </Section>
  );
}
