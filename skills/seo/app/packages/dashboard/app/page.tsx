"use client";

import { useCallback, useEffect, useState } from "react";

import { PlaybookStudio } from "./playbook-studio";
import { Queue } from "./queue";
import { Refresh } from "./refresh";
import { SettingsForm } from "./settings";
import { api, messageOf, Note, usd, type State } from "./shared";

const TABS = [["queue", "Queue"], ["playbook", "Playbook"], ["refresh", "Refresh"], ["settings", "Settings"]] as const;
type Tab = (typeof TABS)[number][0];

export default function Page() {
  const [tab, setTab] = useState<Tab>("queue");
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
    const read = () => setTab(TABS.find(([key]) => `#${key}` === location.hash)?.[0] ?? "queue");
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
        <h1 className="text-lg font-semibold">SEO articles{state?.settings.client.name ? <span className="font-normal text-muted-foreground"> for {state.settings.client.name}</span> : null}</h1>
        {state ? <p className="text-sm text-muted-foreground">Spent in 30 days: {usd(state.spent.usd30d)}</p> : null}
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
            {tab === "queue" ? <Queue state={state} reload={load} /> : null}
            {/* Kept while other tabs are open, so unsaved text is not lost. */}
            <div hidden={tab !== "playbook"}><PlaybookStudio missing={state.missing} reload={load} /></div>
            {tab === "refresh" ? <Refresh state={state} reload={load} /> : null}
            <div hidden={tab !== "settings"}><SettingsForm state={state} reload={load} /></div>
          </>
        )}
      </main>
    </div>
  );
}
