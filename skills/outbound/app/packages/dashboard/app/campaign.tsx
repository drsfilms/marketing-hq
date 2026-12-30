"use client";

import { ArrowLeft } from "lucide-react";

import { InboxTab } from "./inbox";
import { Leads } from "./leads";
import { Mode } from "./mode";
import { PlaybookTab } from "./playbook";
import type { CampaignRow } from "./shared";

export const TABS = [["inbox", "Inbox"], ["playbook", "Playbook"], ["leads", "Leads"]] as const;
export type Tab = (typeof TABS)[number][0];

export function CampaignPage({ campaign, tab, thread, reload }: { campaign: CampaignRow; tab: Tab; thread: string | null; reload: () => Promise<void> }) {
  const at = `#c/${encodeURIComponent(campaign.id)}`;
  return (
    <>
      <div>
        <a href="#" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" />All campaigns</a>
        <h2 className="mt-1 break-words text-xl font-semibold">{campaign.name}</h2>
      </div>
      <Mode campaign={campaign} reload={reload} />
      <nav className="flex gap-1 overflow-x-auto border-b" aria-label="Campaign">
        {TABS.map(([key, label]) => (
          <a key={key} href={`${at}/${key}`} aria-current={tab === key ? "page" : undefined}
            className={`-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium ${tab === key ? "border-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
            {label}{key === "inbox" && campaign.needsYou ? ` (${campaign.needsYou})` : ""}
          </a>
        ))}
      </nav>
      {/* Kept while other tabs are open, so unsaved text is not lost. */}
      <div hidden={tab !== "playbook"}><PlaybookTab id={campaign.id} reload={reload} /></div>
      <div hidden={tab !== "inbox"}><InboxTab campaign={campaign} at={at} thread={thread} reload={reload} /></div>
      {tab === "leads" ? <Leads id={campaign.id} /> : null}
    </>
  );
}
