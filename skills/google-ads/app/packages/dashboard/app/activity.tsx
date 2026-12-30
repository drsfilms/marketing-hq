"use client";

import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, ConfirmButton, messageOf, Note, RunLog, Section, useAction, useRun, when, type Change, type Props } from "./shared";

export function Runs({ state }: Pick<Props, "state">) {
  const [id, setId] = useState<number | null>(null);
  const current = id ?? state.runs[0]?.id ?? null;
  const run = useRun(current);
  return <div className="grid gap-4 md:grid-cols-[17rem_minmax(0,1fr)]">
    <Section title="Runs">
      {!state.runs.length && <p className="text-sm">No runs yet.</p>}
      <div className="max-h-64 overflow-y-auto md:max-h-[70vh]">
        {state.runs.map((r) => <button key={r.id} onClick={() => setId(r.id)} aria-pressed={r.id === current}
          className="block w-full rounded-md p-2 text-left text-sm hover:bg-muted aria-pressed:bg-muted">
          #{r.id} · {r.kind} · {r.status}<br /><span className="text-xs text-muted-foreground">{when(r.created_at)} · ${r.usd.toFixed(5)}</span>
        </button>)}
      </div>
    </Section>
    <div className="min-w-0">
      <Section title={run ? `Run #${run.id} · ${run.status}` : "Report"}>
        {run ? <>
          {run.result != null && <pre className="mb-5 max-h-96 overflow-auto whitespace-pre-wrap break-words font-sans text-sm">{String((run.result as { report?: string }).report ?? JSON.stringify(run.result, null, 2))}</pre>}
          <h3 className="mb-2 text-sm font-semibold">Trace</h3>
          <RunLog run={run} />
        </> : <p className="text-sm">Choose a run to see the steps.</p>}
      </Section>
    </div>
  </div>;
}

export function Changes({ state, reload }: Props) {
  const [rows, setRows] = useState<Change[]>([]);
  const [filter, setFilter] = useState("all");
  const { busy, note, setNote, act } = useAction(reload);
  useEffect(() => {
    let ignore = false;
    api<Change[]>("GET", "changes").then((list) => { if (!ignore) setRows(list); }).catch((e) => setNote({ ok: false, text: messageOf(e) }));
    return () => { ignore = true; };
  }, [state, setNote]);
  const decide = (id: number, action: string) => act(action, async () => {
    const result = await api("POST", `changes/${id}/${action}`);
    if (result.error && action !== "checked") throw new Error(`#${id} ${result.status} · ${result.error}`);
    return `Change #${result.id} · ${result.status}`;
  });
  const disabled = !!busy || !!state.spent.running;
  const visible = rows.filter((r) => filter === "all" || r.status === filter);
  return <Section title="Changes" about={state.mode === "off" ? "Writes are off. Approval and undo only validate." : "Review the exact request before sending. Approval checks the live account again."}>
    <div className="mb-4 flex flex-wrap gap-1">
      {["all", "waiting", "applied", "refused", "unknown", "undone", "validated", "checked"].map((name) =>
        <Button size="sm" key={name} className="capitalize" variant={filter === name ? "default" : "outline"} onClick={() => setFilter(name)}>{name}</Button>)}
    </div>
    <Note note={note} />
    {!visible.length && <p className="text-sm text-muted-foreground">No changes here.</p>}
    {visible.map((r) => <article key={r.id} className="space-y-2 border-t py-4 text-sm">
      <div className="flex flex-wrap items-center gap-2"><Badge variant={r.status === "unknown" ? "destructive" : r.status === "waiting" ? "warning" : "secondary"}>{r.status}</Badge>
        <strong>#{r.id} · {r.tool.replaceAll("_", " ")}</strong><span className="text-muted-foreground">{when(r.created_at)} · Run #{r.run_id}</span></div>
      <p className="break-words">{[r.input.campaign, r.input.term, r.input.matchType, r.input.adGroupId, r.input.resourceName,
        Array.isArray(r.input.terms) && r.input.terms.join(", "), r.input.reason].filter(Boolean).join(" · ")}</p>
      {r.seeded_by && <p className="break-words">Keywords submitted by {r.seeded_by}</p>}
      {r.approved_by && <p className="break-words">Approved by {r.approved_by}</p>}
      {r.refused_by && <p className="break-words">Refused by {r.refused_by}</p>}
      {r.undo_by && <p className="break-words">Undo requested by {r.undo_by}</p>}
      {r.checked_by && <p className="break-words">Checked by {r.checked_by}</p>}
      {r.plan?.previous && <p>Testing {r.plan.previous.testingDaily} → {String(r.input.testingDaily)} · Winners {r.plan.previous.winnersDaily} → {String(r.input.winnersDaily)}</p>}
      {r.result?.error != null && <p className="break-words">{String(r.result.error)}</p>}
      <details><summary className="cursor-pointer text-muted-foreground">Request and result</summary>
        <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs">{JSON.stringify({ input: r.input, plan: r.plan, result: r.result }, null, 2)}</pre></details>
      {r.status === "waiting" && <div className="flex gap-2">
        <ConfirmButton size="sm" disabled={disabled} question={state.mode === "off" ? "Validate only?" : "Apply now?"} onConfirm={() => decide(r.id, "approve")}>Approve{r.tool === "promote_search_term" && !r.plan?.brand && " · up to $1"}</ConfirmButton>
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => decide(r.id, "refuse")}>Refuse</Button></div>}
      {!r.undo_of && (r.status === "undone" || (r.status === "refused" && (r.refused_by || r.result?.reason === "Declined by a person."))) &&
        <ConfirmButton variant="outline" size="sm" disabled={disabled} question={state.mode === "off" ? "Validate only?" : "Create a new proposal?"}
          onConfirm={() => decide(r.id, "reconsider")}>Propose again{r.tool === "promote_search_term" && " · up to $1"}</ConfirmButton>}
      {r.status === "applied" && !r.undo_of && ["add_negative", "pause_ad_group", "rebalance_budgets"].includes(r.tool) &&
        <ConfirmButton variant="outline" size="sm" disabled={disabled} question="Request undo?" onConfirm={() => decide(r.id, "undo")}>Undo</ConfirmButton>}
      {r.status === "unknown" && <div className="space-y-2"><p>Check Google Ads. Writes stay blocked until you have checked the result.</p>
        <ConfirmButton disabled={disabled} size="sm" question="Allow writes again?" onConfirm={() => decide(r.id, "checked")}>I checked Google Ads</ConfirmButton></div>}
    </article>)}
  </Section>;
}
