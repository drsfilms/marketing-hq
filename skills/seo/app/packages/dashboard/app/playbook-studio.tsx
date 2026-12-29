"use client";

import { FlaskConical, Loader2, RotateCcw, Save } from "lucide-react";
import { useEffect, useState } from "react";
import { markdownToHtml } from "@app/core/seo/markdown";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, messageOf, Note, RunLog, Section, useAction, useRun } from "./shared";

// The texts of all five steps are kept here, so a test uses what is in the editor, saved or not, and never touches what the
// daily job uses.

interface Step { key: string; label: string; content: string; changed: boolean }

export function PlaybookStudio({ missing, reload }: { missing: string[]; reload: () => Promise<void> }) {
  const [steps, setSteps] = useState<Step[]>([]);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [active, setActive] = useState("research");
  const [keyword, setKeyword] = useState("");
  const [runId, setRunId] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { busy, note, setNote, act } = useAction();
  const run = useRun(runId, reload);
  const testing = runId !== null && (run === null || run.status === "running");

  const take = (next: Step[], only?: string) => {
    setSteps(next);
    setTexts((prev) => Object.fromEntries(next.map((s) => [s.key, only && s.key !== only ? prev[s.key] ?? s.content : s.content])));
  };
  useEffect(() => { api<Step[]>("GET", "playbooks").then((s) => take(s), (e) => setProblem(messageOf(e))); }, []);
  const step = steps.find((s) => s.key === active);
  if (!step) return problem ? <Note note={{ ok: false, text: problem }} /> : <p className="text-sm text-muted-foreground">Loading…</p>;
  const unsaved = (s: Step) => texts[s.key] !== s.content;

  return (
    <div className="space-y-5">
      <Section title="Playbook" about="What each step of an article is told. Nothing changes for real articles until you save; the test below uses the text as it is here.">
        <div className="flex flex-wrap gap-1" role="group" aria-label="Steps">
          {steps.map((s) => (
            <Button key={s.key} size="sm" variant={s.key === active ? "secondary" : "ghost"} aria-pressed={s.key === active} onClick={() => { setActive(s.key); setNote(null); }}>
              {s.label}{unsaved(s) ? " (unsaved)" : s.changed ? " (yours)" : ""}
            </Button>
          ))}
        </div>
        <Textarea className="mt-3 font-mono text-xs leading-relaxed" aria-label={`Instructions for ${step.label}`} rows={10} value={texts[active] ?? ""} onChange={(e) => setTexts({ ...texts, [active]: e.target.value })} />
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-xl text-xs text-muted-foreground">No links, no dashes and no dates that age are fixed rules in the code, not here.</p>
          <div className="flex gap-2">
            {step.changed ? <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => act("reset", async () => { take(await api("DELETE", `playbooks/${active}`), active); return "Back to the default."; })}><RotateCcw />Use the default</Button> : null}
            <Button size="sm" disabled={busy !== null || !unsaved(step)} onClick={() => act("save", async () => { take(await api("PUT", `playbooks/${active}`, { content: texts[active] }), active); return "Saved."; })}><Save />Save</Button>
          </div>
        </div>
        <div className="mt-2"><Note note={note} /></div>
      </Section>

      <Section title="Test it" about="Writes a whole article for any keyword with the texts above. It costs about $0.15 to $0.20, takes a few minutes, and goes neither into the queue nor to the CMS.">
        <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void act("test", async () => { setRunId((await api("POST", "test", { keyword, playbooks: texts })).run); }); }}>
          <Input className="min-w-0 flex-1 basis-60" aria-label="Keyword to test" value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="A keyword to test with" />
          <Button type="submit" disabled={!keyword.trim() || testing || busy !== null || missing.length > 0}>{testing ? <Loader2 className="animate-spin" /> : <FlaskConical />}Write a test article</Button>
        </form>
        {missing.length ? <p className="mt-2 text-sm text-muted-foreground">Fill in <a className="underline underline-offset-4" href="#settings">Settings</a> first: {missing.join(", ")}.</p> : null}
        {run ? <div className="mt-4"><RunLog run={run} /></div> : null}
        {run?.result ? (
          <div className="mt-4 rounded-md border p-4">
            <h3 className="text-lg font-semibold">{run.result.title}</h3>
            <p className="mt-1 text-sm text-muted-foreground">{run.result.meta_description}</p>
            <div className="article max-w-2xl break-words text-sm" dangerouslySetInnerHTML={{ __html: markdownToHtml(run.result.markdown) }} />
          </div>
        ) : null}
      </Section>
    </div>
  );
}
