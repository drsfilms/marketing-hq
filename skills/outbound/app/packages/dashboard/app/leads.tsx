"use client";

import type { InstantlyLead } from "@app/core/outbound/instantly";
import { Search } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, messageOf, Note, Section, when } from "./shared";

const STATUS: Record<number, [string, BadgeProps["variant"]]> = {
  1: ["Active", "success"], 2: ["Paused", "warning"], 3: ["Completed", "secondary"], [-1]: ["Bounced", "destructive"], [-2]: ["Unsubscribed", "destructive"], [-3]: ["Skipped", "warning"],
};
const INTEREST: Record<number, string> = {
  0: "Out of office", 1: "Interested", 2: "Meeting booked", 3: "Meeting completed", 4: "Won", [-1]: "Not interested", [-2]: "Wrong person", [-3]: "Lost", [-4]: "No show",
};

export function Leads({ id }: { id: string }) {
  const [leads, setLeads] = useState<InstantlyLead[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [asked, setAsked] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(async (after?: string) => {
    try {
      const page = await api<{ leads: InstantlyLead[]; next: string | null }>("GET", `campaigns/${encodeURIComponent(id)}/leads?${new URLSearchParams({ ...(asked && { search: asked }), ...(after && { after }) })}`);
      setLeads((old) => (after && old ? [...old, ...page.leads] : page.leads));
      setNext(page.next);
      setProblem(null);
    } catch (e) {
      setProblem(messageOf(e));
    }
  }, [id, asked]);
  useEffect(() => { void load(); }, [load]);
  return (
    <Section title="Leads" about="From Instantly. Add and remove leads there."
      actions={<form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); setAsked(search.trim()); }}><Input className="h-8" aria-label="Search leads" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name or email" /><Button size="sm" variant="outline" type="submit"><Search />Search</Button></form>}>
      {problem ? <Note note={{ ok: false, text: problem }} /> : null}
      {!leads ? (problem ? null : <p className="text-sm text-muted-foreground">Loading…</p>) : !leads.length ? <p className="text-sm text-muted-foreground">No leads{asked ? ` for “${asked}”` : " yet"}.</p> : (
        <ul className="divide-y rounded-md border text-sm">
          {leads.map((lead) => (
            <li key={lead.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 p-3">
              <span className="min-w-0 flex-1 basis-60"><span className="block break-words font-medium">{lead.name ?? lead.email ?? "Unknown"}</span><span className="block break-all text-xs text-muted-foreground">{[lead.name && lead.email, lead.companyName].filter(Boolean).join(" · ")}</span></span>
              <span className="text-xs text-muted-foreground">{lead.openCount} opened · {lead.replyCount} {lead.replyCount === 1 ? "reply" : "replies"}{lead.lastContact ? ` · ${when(lead.lastContact)}` : ""}</span>
              {lead.interestStatus !== null && INTEREST[lead.interestStatus] ? <Badge variant="info">{INTEREST[lead.interestStatus]}</Badge> : null}
              {lead.status !== null && STATUS[lead.status] ? <Badge variant={STATUS[lead.status][1]}>{STATUS[lead.status][0]}</Badge> : null}
            </li>
          ))}
        </ul>
      )}
      {next ? <Button className="mt-3" size="sm" variant="outline" onClick={() => load(next)}>More leads</Button> : null}
    </Section>
  );
}
