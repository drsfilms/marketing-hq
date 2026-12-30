"use client";

import { useCallback, useEffect, useState } from "react";

import { Overview } from "./overview";
import { Changes, Runs } from "./activity";
import { Keywords } from "./keywords";
import { Settings } from "./settings";
import { api, messageOf, Note, usd, type State } from "./shared";

const TABS = [["overview", "Overview"], ["changes", "Changes"], ["runs", "Runs"], ["keywords", "Keywords"], ["settings", "Settings"]] as const;
type Tab = (typeof TABS)[number][0];

export default function Page() {
  const [tab, setTab] = useState<Tab>("overview");
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setState(await api<State>("GET", "state"));
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    }
  }, []);

  useEffect(() => {
    const read = () => setTab(TABS.find(([key]) => `#${key}` === location.hash)?.[0] ?? "overview");
    read();
    addEventListener("hashchange", read);
    return () => removeEventListener("hashchange", read);
  }, []);
  const running = (state?.spent.running ?? 0) > 0;
  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, running ? 4000 : 30_000);
    return () => clearInterval(timer);
  }, [load, running]);

  return (
    <div className="mx-auto max-w-5xl px-4 pb-16">
      <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-4">
        <h1 className="text-lg font-semibold">Google Ads{state?.settings.display_name ? <span className="font-normal text-muted-foreground"> for {state.settings.display_name}</span> : null}</h1>
        {state ? <p className="text-sm text-muted-foreground">Last 24 hours · {usd(state.spent.usd24h)} of {usd(state.spent.limit24h)}</p> : null}
      </header>
      <nav className="mb-5 flex gap-1 overflow-x-auto border-b" aria-label="Sections">
        {TABS.map(([key, label]) => (
          <a key={key} href={`#${key}`} aria-current={tab === key ? "page" : undefined}
            className={`-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium ${tab === key ? "border-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
            {label}
          </a>
        ))}
      </nav>
      <main className="space-y-5">
        {error ? <Note note={{ ok: false, text: error }} /> : null}
        {!state ? (error ? null : <p className="text-sm text-muted-foreground">Loading…</p>) : (
          <>
            {tab === "overview" && <Overview state={state} reload={load} />}
            {tab === "changes" && <Changes state={state} reload={load} />}
            {tab === "runs" && <Runs state={state} />}
            {tab === "keywords" && <Keywords state={state} reload={load} />}
            <div hidden={tab !== "settings"}><Settings state={state} reload={load} /></div>
          </>
        )}
      </main>
    </div>
  );
}
