"use client";

import { ScanSearch } from "lucide-react";
import { useState } from "react";

import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, ConfirmButton, day, Note, RunLog, Section, useAction, useRun, type Audit, type State } from "./shared";

const DECISION: Record<string, [string, BadgeProps["variant"]]> = {
  refresh: ["Has gaps", "warning"], expand: ["Too thin", "warning"], dedupe: ["Duplicate", "info"], leave: ["Leave as it is", "success"],
};
const MODE = { off: "The daily check is off.", report: "The daily job checks articles and changes nothing.", write: "The daily job rewrites articles on the site." } as const;

export function Refresh({ state, reload }: { state: State; reload: () => Promise<void> }) {
  const [runId, setRunId] = useState<number | null>(null);
  const { busy, note, act } = useAction(reload);
  const run = useRun(runId, reload);
  const published = state.counts.published ?? 0;
  const canWrite = state.settings.cms.type !== "none" && state.cms.missingSecrets.length === 0;
  const start = (body: object) => act("start", async () => { setRunId((await api("POST", "refresh", body)).run); });
  const off = busy !== null || published === 0 || run?.status === "running";

  return (
    <>
      <Section title="Articles on the site, against what ranks now"
        about={<>{MODE[state.settings.refresh.mode]} Checking one costs about half a cent, rewriting one about $0.05 to $0.10. {state.google ? "" : "Google Search Console is not connected, so this works without impressions. "}<a className="underline underline-offset-4" href="#settings">Change</a></>}
        actions={<Button size="sm" disabled={off} onClick={() => start({})}><ScanSearch />Check now</Button>}>
        <div className="space-y-4">
          <Note note={note} />
          {run ? <div className="rounded-md bg-muted/50 p-3"><RunLog run={run} /></div> : null}
          {published === 0 ? <p className="text-sm text-muted-foreground">Nothing is on the site yet.</p> : state.audits.length === 0 ? <p className="text-sm text-muted-foreground">Nothing has been checked yet.</p> : null}
          {state.audits.length ? <ul className="divide-y rounded-md border">{state.audits.map((a) => <Row key={a.slug} a={a} off={off} canWrite={canWrite} start={start} />)}</ul> : null}
        </div>
      </Section>
    </>
  );
}

function Row({ a, off, canWrite, start }: { a: Audit; off: boolean; canWrite: boolean; start: (body: object) => void }) {
  const rewritten = a.refreshed_at === a.audited_at;
  const [label, variant] = rewritten ? (["Rewritten", "success"] as const) : DECISION[a.decision] ?? ([a.decision, "secondary"] as const);
  const edited = /its text was changed in/.test(a.decision_reason);
  const gaps = a.gap_trace.serper?.missing_subtopics ?? [];
  const rank = a.gap_trace.serper?.own_rank;
  const facts = [
    `${a.word_count} words`, a.impressions_28d !== null && `${a.impressions_28d.toLocaleString()} impressions, ${a.clicks_28d ?? 0} clicks in 28 days`,
    a.avg_position_28d !== null && `average position ${a.avg_position_28d.toFixed(1)}`, rank && `number ${rank} on the first page when checked`,
    `checked ${day(a.audited_at)}`, a.refreshed_at && `rewritten ${day(a.refreshed_at)}`,
  ].filter(Boolean).join(" · ");
  return (
    <li className="p-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-60"><p className="break-words font-medium">{a.title ?? a.slug}</p><p className="break-words text-sm text-muted-foreground">{facts}</p></div>
        <Badge variant={variant}>{label}</Badge>
        <div className="flex gap-1">
          <Button size="sm" variant="ghost" disabled={off} onClick={() => start({ slug: a.slug })}>Check</Button>
          {canWrite && !rewritten && (a.decision !== "leave" || edited) ? <ConfirmButton size="sm" variant="ghost" disabled={off} question={edited ? "Replace the text in the CMS?" : "Rewrite it on the site?"} onConfirm={() => start({ slug: a.slug, write: true, overwrite: edited })}>Rewrite</ConfirmButton> : null}
        </div>
      </div>
      <details className="mt-2 text-sm">
        <summary className="cursor-pointer text-muted-foreground">Why</summary>
        <p className="mt-1 break-words">{a.decision_reason}</p>
        {gaps[0] && !a.decision_reason.includes(gaps[0]) ? <ul className="mt-2 list-disc space-y-1 pl-5">{gaps.map((gap) => <li key={gap} className="break-words">{gap}</li>)}</ul> : null}
        {a.gap_trace.gsc_queries?.length ? <p className="mt-2 break-words text-muted-foreground">Searches that show it: {a.gap_trace.gsc_queries.slice(0, 8).map((q) => `${q.query} (${q.impressions_28d})`).join(", ")}</p> : null}
      </details>
    </li>
  );
}
