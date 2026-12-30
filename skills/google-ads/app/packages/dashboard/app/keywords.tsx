"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, ConfirmButton, messageOf, money, Note, Section, Table, useAction, type List, type Props } from "./shared";
import type { ResearchKeyword } from "@app/core/google-ads/research";

const split = (text: string) => text.split(/[\n,]/).map((v) => v.trim()).filter(Boolean);

export function Keywords({ state, reload }: Props) {
  const [list, setList] = useState<List | null>(null);
  const [offset, setOffset] = useState(0);
  const [url, setUrl] = useState(state.settings.seed.target || state.settings.promotion.landing_page_url);
  const [text, setText] = useState("");
  const [ideas, setIdeas] = useState<ResearchKeyword[]>([]);
  const [reviewed, setReviewed] = useState("");
  const { act, busy, note, setNote } = useAction(reload);
  const disabled = !!busy || !!state.spent.running;
  const fmt = money(state);
  useEffect(() => {
    let ignore = false;
    api<List>("GET", "keywords?offset=" + offset).then((r) => { if (!ignore) setList(r); }).catch((error) => setNote({ ok: false, text: messageOf(error) }));
    return () => { ignore = true; };
  }, [offset, state, setNote]);

  const find = (source: string) => act(source, async () => {
    const result = await api("POST", "research", { source, url, terms: split(text), ...(source === "paid" && { limitUsd: state.price }) });
    setIdeas(result.keywords);
    setReviewed(result.keywords.map((r: ResearchKeyword) => r.term).join("\n"));
    if (result.error) throw new Error(result.error);
    return [`${result.keywords.length} ideas. Review the list below.`, result.classifierUnavailable && "Intent check unavailable.",
      result.droppedOffIntent?.length && `${result.droppedOffIntent.length} off intent.`, result.usd && `Cost $${result.usd.toFixed(5)}.`].filter(Boolean).join(" ");
  });
  const seed = () => act("seed", async () => {
    const result = await api("POST", "seed", { reviewed: true, terms: split(reviewed) });
    if (result.error) throw new Error(result.error);
    return `Change #${result.id} · ${result.status}. Check Changes for details.`;
  });
  return <>
    <Section title="First keywords for Testing" about="Choose from the account, paste a list or start with a website. Keyword Planner is free. Only the paid backup uses DataForSEO and the intent check.">
      <div className="space-y-3 text-sm">
        <label className="block">Website<Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" /></label>
        <label className="block">Keywords, one per line (optional for a website, up to 20 for Google)
          <Textarea value={text} onChange={(e) => setText(e.target.value)} /></label>
        <div className="flex flex-wrap gap-2">
          <Button disabled={disabled} onClick={() => find("account")} variant="outline">From account</Button>
          <Button disabled={disabled || !text.trim()} onClick={() => find("paste")} variant="outline">Use pasted list</Button>
          <Button disabled={disabled || !url} onClick={() => find("planner")}>Keyword Planner</Button>
          <ConfirmButton disabled={disabled || !url} variant="outline" question="Pay for research?" onConfirm={() => find("paid")}>DataForSEO · up to ${state.price}</ConfirmButton>
        </div>
        {ideas.length > 0 && <Table headers={["Idea", "Searches", "Competition", "Low bid", "High bid"]} rows={ideas.map((r) => [r.term, r.volumeKnown ? r.searchVolume : "—", r.competition ?? "—", fmt(r.lowBid), fmt(r.highBid)])} />}
        <label className="block">Reviewed list · {state.settings.seed.match_type} · up to {state.settings.seed.max_keywords}
          <Textarea rows={5} value={reviewed} onChange={(e) => setReviewed(e.target.value)} /></label>
        <p>If Testing has no enabled group, adding keywords creates a Discovery group and an ad with the copy in Settings.</p>
        <ConfirmButton disabled={disabled || !reviewed.trim()} question="Use this list?" onConfirm={seed}>
          {state.mode === "off" ? "Validate list" : state.mode === "ask" ? "Send for approval" : "Add to Testing"}</ConfirmButton>
        {busy && <p>Working…</p>}<Note note={note} />
      </div>
    </Section>
    {list && <>
      <Section title="Keywords"><Table headers={["Keyword", "Match", "Campaign", "Group", "Status"]} rows={list.positives.map((r) => [r.term, r.matchType, r.campaignName, r.adGroupName, r.status])} /></Section>
      <Section title="Negatives"><Table headers={["Keyword", "Match", "Campaign", "Scope", "Group or list"]} rows={list.negatives.map((r) => [r.term, r.matchType, r.campaignName, r.scope, "sharedSetName" in r ? String(r.sharedSetName) : "adGroupName" in r ? String(r.adGroupName) : "—"])} /></Section>
      <Section title="Search terms" about={`Last ${state.settings.thresholds.lookback_days} days by spend`} actions={<>
        <Button variant="outline" size="sm" disabled={!offset} onClick={() => setOffset(offset - 100)}>Previous</Button>
        <Button variant="outline" size="sm" disabled={list.terms.length < 100} onClick={() => setOffset(offset + 100)}>Next</Button></>}>
        <Table headers={["Search", "Campaign", "Group", "Spend", "Conversions", "CPA"]} rows={list.terms.map((r) => [r.term, r.campaign, r.adGroupName, fmt(r.spend), r.conversions, fmt(r.cpa)])} />
      </Section>
    </>}
  </>;
}
