"use client";

import type { CampaignAnalytics } from "@app/core/outbound/instantly";
import { instantlyStatusLabel } from "@app/core/outbound/playbook";
import { Inbox, RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, messageOf, MODES, Note, outcome, RunLog, Section, usd, useAction, useRun, when, type State } from "./shared";

const NUMBERS = [["leads", "Leads"], ["sent", "Sent"], ["opens", "Opened"], ["replies", "Replies"], ["bounced", "Bounced"]] as const;

export function Campaigns({ state, reload }: { state: State; reload: () => Promise<void> }) {
  const { connected, campaigns, runs } = state;
  const [numbers, setNumbers] = useState<Map<string, CampaignAnalytics>>(new Map());
  const [problem, setProblem] = useState<string | null>(null);
  const [runId, setRunId] = useState<number | null>(null);
  const { busy, note, act } = useAction(reload);
  const run = useRun(runId, reload);
  const on = campaigns.filter((c) => c.mode !== "off");
  const checks = runs.filter((r) => r.kind === "check" && (r.status !== "done" || r.result?.handled || r.result?.problems?.length || r.result?.note)).slice(0, 10);

  useEffect(() => {
    if (!connected || !campaigns.length) return;
    api<CampaignAnalytics[]>("GET", "analytics").then((all) => { setNumbers(new Map(all.map((n) => [n.campaignId, n]))); setProblem(null); }, (e) => setProblem(messageOf(e)));
  }, [connected, campaigns.length]);

  if (!connected) {
    return (
      <Section title="Instantly is not connected" about="This app answers replies to your Instantly campaigns. It needs an Instantly API key, saved as the secret INSTANTLY_API_KEY. Ask the agent that deployed the app to add it.">
        <p className="text-sm text-muted-foreground">Nothing is read or sent until then.</p>
      </Section>
    );
  }
  return (
    <>
      <Section title="Campaigns"
        about={on.length ? `${on.length} of ${campaigns.length} ${on.length === 1 ? "is" : "are"} on. New replies are looked at every 10 minutes.` : "Every campaign is off until you switch it on. Open one to write its playbook and test it."}
        actions={<>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => act("sync", async () => { const r = await api("POST", "sync"); return `${r.synced} in Instantly, ${r.added} new here${r.gone ? `, ${r.gone} no longer there` : ""}.`; })}><RefreshCw className={busy === "sync" ? "animate-spin" : ""} />Sync</Button>
          {on.length ? <Button size="sm" disabled={busy !== null || run?.status === "running"} onClick={() => act("check", async () => { setRunId((await api("POST", "check")).run); })}><Inbox />Check now</Button> : null}
        </>}>
        <div className="space-y-4">
          <Note note={note} />
          {run ? (
            <div className="rounded-md bg-muted/50 p-3">
              <p className="mb-2 flex justify-between gap-2 text-sm font-medium"><span>{run.result ? outcome(run.result) : "Looking for new replies"}</span><button type="button" aria-label="Close" onClick={() => setRunId(null)}><X className="size-4" /></button></p>
              <RunLog run={run} />
            </div>
          ) : null}
          {campaigns.length ? (
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-sm">
                <thead className="text-left text-muted-foreground">
                  <tr className="border-b">
                    <th scope="col" className="p-3 font-medium">Campaign</th><th scope="col" className="p-3 font-medium">Answers</th>
                    {NUMBERS.map(([key, label]) => <th key={key} scope="col" className={`p-3 text-right font-medium ${key === "replies" ? "" : "hidden sm:table-cell"}`}>{label}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {campaigns.map((c) => (
                    <tr key={c.id} className="relative hover:bg-muted/50">
                      <td className="min-w-0 p-3">
                        <a href={`#c/${encodeURIComponent(c.id)}`} className="break-words font-medium after:absolute after:inset-0">{c.name}</a>
                        <p className="text-xs text-muted-foreground">{instantlyStatusLabel(c.status)}{c.mode !== "off" && c.lastCheckedAt ? ` · looked at ${when(c.lastCheckedAt)}` : ""}</p>
                        {c.lastError && c.mode !== "off" ? <p className="break-words text-xs text-red-700 dark:text-red-400">{c.lastError}</p> : null}
                      </td>
                      <td className="p-3"><div className="flex flex-wrap gap-1"><Badge variant={MODES[c.mode].variant}>{MODES[c.mode].label}</Badge>{c.needsYou ? <Badge variant="warning">{c.needsYou} for you</Badge> : null}</div></td>
                      {NUMBERS.map(([key]) => <td key={key} className={`p-3 text-right tabular-nums ${key === "replies" ? "" : "hidden sm:table-cell"}`}>{numbers.get(c.id)?.[key].toLocaleString() ?? "–"}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="text-sm text-muted-foreground">No campaigns yet. Press Sync to get them from Instantly.</p>}
          {problem ? <Note note={{ ok: false, text: `The numbers did not come: ${problem}` }} /> : null}
        </div>
      </Section>
      {checks.length ? (
        <Section title="Last checks" about={`Spent in 30 days: ${usd(state.spent.usd30d)}.`}>
          <ul className="divide-y rounded-md border text-sm">
            {checks.map((r) => (
              <li key={r.id} className="flex flex-wrap justify-between gap-x-4 gap-y-1 p-3">
                <span className="min-w-0 flex-1 basis-60 break-words">{r.status === "running" ? "Working…" : r.error ? <span className="text-red-700 dark:text-red-400">{r.error}</span> : outcome(r.result)}</span>
                <span className="text-muted-foreground">{when(r.created_at)} · {usd(r.usd)}</span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </>
  );
}
