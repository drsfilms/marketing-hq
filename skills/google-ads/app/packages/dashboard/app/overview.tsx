"use client";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, ConfirmButton, money, Note, Section, Table, useAction, when, type Props } from "./shared";

function delta(a: number | null, b: number | null) {
  if (a == null || b == null || b === 0) return "—";
  return ((a - b) / b).toLocaleString("en-US", { style: "percent", signDisplay: "exceptZero" });
}

export function Overview({ state: s, reload }: Props) {
  const { act, note, busy } = useAction(reload);
  const { sync, settings } = s;
  const fmt = money(s);
  const start = (path: string) => act(path, async () => {
    const { run } = await api("POST", path);
    return `Started run #${run}. Follow it in Runs.`;
  });
  const disabled = !!busy || !!s.spent.running;
  const max = Math.max(...s.daily.map((d) => d.spend), 1);
  const latest = s.runs[0];
  return <>
    <Section title={sync.account?.name || "Account"} about={sync.account ? `${sync.account.id} · ${sync.account.timeZone} · through ${sync.through ?? "—"}` : "Start in Settings, then sync the account."}
      actions={<>
        <Button disabled={disabled} variant="outline" onClick={() => start("sync")}>Sync</Button>
        <ConfirmButton disabled={disabled || !!s.missing.length} question={s.mode === "auto" ? "Run and apply?" : "Run now?"} onConfirm={() => start("run")}>Run review · up to $1</ConfirmButton>
      </>}>
      <div className="flex flex-wrap gap-2">
        <Badge variant={s.mode === "off" ? "secondary" : "warning"}>{s.mode === "off" ? "Validate only" : s.mode === "ask" ? "Ask before writes" : "Auto writes"}</Badge>
        <Badge variant="outline">{settings.daily ? "Daily at 8 am New York" : "Daily review off"}</Badge>
        <Badge variant={sync.stale ? "warning" : "success"}>{sync.stale ? "Writes blocked" : "Up to date"}{sync.age != null && ` · ${sync.age.toFixed(1)} h old`}</Badge>
      </div>
      <div className="mt-3 space-y-2 text-sm">
        <Note note={note} />
        {sync.warnings.map((text, i) => <p key={i} className="break-words text-amber-700 dark:text-amber-400">{text}</p>)}
        {latest && <a href="#runs" className="block underline underline-offset-4">Run #{latest.id} · {latest.kind} · {latest.status}</a>}
        {latest?.error && <Note note={{ ok: false, text: latest.error }} />}
        {s.note && <Note note={{ ok: false, text: s.note }} />}
        {s.missing.length ? <><h3 className="font-medium">Before the first review</h3>
          <ul className="list-disc space-y-1 pl-5">{s.missing.map((item) => <li key={item}>{item}</li>)}</ul>
          <a href="#settings" className="inline-block underline underline-offset-4">Open Settings</a></> : "Ready for a review."}
        <details open={sync.reports.some((r) => !!r.last_error)}><summary className="cursor-pointer">Sync reports</summary>
          <Table headers={["Report", "Last success", "Newest day", "Status"]} rows={sync.reports.map((r) =>
            [r.report, when(r.last_success ?? null) || "—", r.newest_day ?? "—", r.last_error || (r.stale ? "Sync needed" : "OK")])} /></details>
      </div>
    </Section>
    <Section title="Account totals" about="Change from the previous period of the same length.">
      <Table headers={["Metric", "7 days", "Change · 7d", "30 days", "Change · 30d"]} rows={([["spend", "Spend"], ["conversions", "Conversions"], ["cpa", "CPA"], ["clicks", "Clicks"], ["impressions", "Impressions"]] as const)
        .map(([k, label]) => [label, ...s.periods.flatMap(({ now, before }) => [!sync.through ? "—" : k === "spend" || k === "cpa" ? fmt(now[k]) : now[k].toLocaleString(), delta(now[k], before[k])])])} />
    </Section>
    <div className="grid gap-4 sm:grid-cols-2">
      <Section title="Daily spend" about="Last 30 complete days">
        {s.daily.length ? <><div className="flex h-32 items-end gap-1 border-b">{s.daily.map((d) =>
          <div key={d.date} className="min-w-0 flex-1 rounded-t-sm bg-emerald-600 dark:bg-emerald-400" title={`${d.date} · ${fmt(d.spend)}`} style={{ height: 100 * d.spend / max + "%" }} />)}</div>
          <div className="mt-2 flex justify-between text-xs text-muted-foreground"><span>{s.daily[0].date}</span><span>{sync.through}</span></div>
          <details className="mt-2 text-sm"><summary className="cursor-pointer">Daily amounts</summary><Table headers={["Date", "Spend"]} rows={s.daily.map((d) => [d.date, fmt(d.spend)])} /></details></> : <p className="text-sm">Sync to see spend.</p>}
      </Section>
      <Section title="Serving health" about={`Impressions per day over ${settings.safeguard.recent_days} days vs ${settings.safeguard.baseline_days} days.`}>
        {Object.entries(s.health).map(([role, h]) => <div key={role} className="mb-4 text-sm">
          <span className="mr-2 font-medium capitalize">{role}</span><Badge variant={!h.configured || sync.stale ? "secondary" : h.healthy ? "success" : "warning"}>
            {!h.configured ? "Choose campaign" : sync.stale ? "Sync needed" : h.healthy ? "Healthy" : "Check serving"}</Badge>
          <p className="mt-1">{h.impressionsRecent.toFixed(1)} vs {h.impressionsBaseline.toFixed(1)} {h.reasons.join(" · ")}</p>
          {h.pacingPct != null && <p className="text-muted-foreground">{(h.pacingPct * 100).toFixed()}% of daily budget
            {h.pacingPct < settings.safeguard.pacing_floor_pct && " · Below pacing floor"}</p>}</div>)}
      </Section>
    </div>
    <Section title="Campaigns" about={`Brand is read-only. Combined daily cap ${fmt(settings.budget.max_total_daily_budget)}.`}>
      <Table headers={["Campaign", "Role", "Status", "Daily budget", "7d spend", "7d CPA", "30d spend", "30d CPA"]} rows={s.campaigns.map((c) => {
        const row = s.breakdown.find((b) => b.campaignId === c.id);
        const role = Object.entries(settings.campaigns).find(([k, v]) => k.endsWith("_id") && v === c.id)?.[0].split("_")[0];
        return [c.name, role || "other", c.status, fmt(c.budgetAmount), fmt(row?.d7.spend), fmt(row?.d7.cpa), fmt(row?.d30.spend), fmt(row?.d30.cpa)];
      })} />
    </Section>
  </>;
}
