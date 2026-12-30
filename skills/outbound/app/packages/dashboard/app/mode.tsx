"use client";

import { REPLY_MODES } from "@app/core/outbound/playbook";

import { Button } from "@/components/ui/button";
import { api, ConfirmButton, MODES, Note, Section, useAction, type CampaignRow } from "./shared";

export function Mode({ campaign, reload }: { campaign: CampaignRow; reload: () => Promise<void> }) {
  const { busy, note, act } = useAction(reload);
  const set = (mode: string) => act(mode, async () => { await api("PUT", `campaigns/${encodeURIComponent(campaign.id)}`, { mode }); });
  return (
    <Section title={`Answers: ${MODES[campaign.mode].label}`} about={MODES[campaign.mode].about}
      actions={REPLY_MODES.filter((mode) => mode !== campaign.mode).map((mode) => mode === "send"
        ? <ConfirmButton key={mode} size="sm" variant="outline" disabled={!campaign.ready || busy !== null} question="Send without asking you?" onConfirm={() => set(mode)}>Turn on auto-send</ConfirmButton>
        : <Button key={mode} size="sm" variant="outline" disabled={busy !== null || (mode === "draft" && !campaign.ready)} onClick={() => set(mode)}>{mode === "off" ? "Turn off" : "Write drafts"}</Button>)}>
      <div className="space-y-2 text-sm text-muted-foreground">
        {campaign.ready ? (campaign.mode === "off" ? <p>When you turn it on, unread replies of the last 48 hours are answered too.</p> : null)
          : <p>The playbook is not finished. Write it, delete its first line and save it, then you can turn this on.</p>}
        <Note note={note} />
        {campaign.lastError && campaign.mode !== "off" ? <Note note={{ ok: false, text: `The last check failed: ${campaign.lastError}` }} /> : null}
      </div>
    </Section>
  );
}
