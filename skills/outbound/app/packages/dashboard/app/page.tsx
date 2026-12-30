"use client";

import { useCallback, useEffect, useState } from "react";

import { CampaignPage, TABS, type Tab } from "./campaign";
import { Campaigns } from "./campaigns";
import { api, messageOf, Note, usd, type State } from "./shared";

/** The address after #: nothing for the list, or c/<campaign>/<tab>/<thread>. */
interface Place { campaign: string | null; tab: Tab; thread: string | null }
function readPlace(): Place {
  const [kind, campaign, tab, thread] = location.hash.slice(1).split("/").map(decodeURIComponent);
  return { campaign: kind === "c" && campaign ? campaign : null, tab: TABS.find(([key]) => key === tab)?.[0] ?? "inbox", thread: thread || null };
}

export default function Page() {
  const [place, setPlace] = useState<Place>({ campaign: null, tab: "inbox", thread: null });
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
    const read = () => setPlace(readPlace());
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

  const campaign = state?.campaigns.find((c) => c.id === place.campaign);
  return (
    <div className="mx-auto max-w-5xl px-4 pb-16">
      <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-4">
        <h1 className="text-lg font-semibold"><a href="#">Cold email replies</a></h1>
        {state ? <p className="text-sm text-muted-foreground">Last 24 hours: {usd(state.spent.usd24h)} of {usd(state.spent.limit24h)}</p> : null}
      </header>
      <main className="space-y-5">
        {error ? <Note note={{ ok: false, text: error }} /> : null}
        {!state ? (error ? null : <p className="text-sm text-muted-foreground">Loading…</p>)
          : !place.campaign ? <Campaigns state={state} reload={load} />
          : campaign ? <CampaignPage key={campaign.id} campaign={campaign} tab={place.tab} thread={place.thread} reload={load} />
          : <p className="text-sm">This campaign is not in the list. <a className="underline underline-offset-4" href="#">All campaigns</a></p>}
      </main>
    </div>
  );
}
