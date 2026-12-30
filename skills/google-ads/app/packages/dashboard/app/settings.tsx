"use client";

import { editSetting } from "./edits";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { api, ConfirmButton, Note, Section, useAction, type Props } from "./shared";

const labels: Record<string, string> = {
  daily: "Run daily at 8 am New York time · up to $1 a run", models: "Models in order, one per line",
  display_name: "Brand name", product_one_liner: "Product in one line",
  "google_ads.customer_id": "Customer ID", "google_ads.login_customer_id": "Manager ID (optional)",
  "campaigns.testing_campaign_id": "Testing", "campaigns.winners_campaign_id": "Winners", "campaigns.brand_protection_campaign_id": "Brand (read-only)",
  "writes.mode": "Write mode", "relevance.product_context": "Which searches are relevant?",
  "seed.language_code": "Language code (en or zh_CN)", "seed.testing_ad_group_id": "Testing group", "seed.target": "Website for research",
  "promotion.brand_headline": "Brand headline", "promotion.headline_pool": "Other headlines, one per line",
  "promotion.descriptions": "Descriptions, one per line", "promotion.brand_terms": "Other brand names, one per line",
  "promotion.competitor_names": "Competitors, one per line", "agent.loop_owns_promotions": "Another process handles promotions",
};
const choices: Record<string, string[]> = {
  "writes.mode": ["off", "ask", "auto"], "seed.match_type": ["PHRASE", "BROAD"], "promotion.competitor_policy": ["refuse", "safe_copy"],
};
const title = (text: string) => text.replaceAll("_", " ").replace(/ pct$/, " (0 to 1)").replace(/^./, (c) => c.toUpperCase()).replace(/cpa/g, "CPA");
const groups = ["account", "campaigns", "writes", "agent", "thresholds", "winners_guardrails", "budget", "safeguard", "relevance", "promotion", "seed"];

export function Settings({ state, reload }: Props) {
  const { act, busy, note } = useAction(reload);
  const [edits, setEdits] = useState<Record<string, string | boolean>>({});
  const [blocked, setBlocked] = useState<string | null>(null);
  const fields = Object.entries(state.settings).flatMap(([name, item]) => {
    const nested = typeof item === "object" && !Array.isArray(item);
    const values: [string, unknown][] = nested ? Object.entries(item) : [[name, item]];
    return values.map(([key, value]) => ({ name: name === "google_ads" || !nested ? "account" : name,
      path: nested ? name + "." + key : key, key, value }));
  }).filter((f) => !f.key.endsWith("_campaign_name"));
  const save = () => act("settings", async () => {
    const patch: Record<string, any> = {};
    for (const { path, value } of fields) {
      const raw = edits[path];
      if (raw === undefined) continue;
      if (typeof value === "number" && raw === "") throw new Error("Enter a number for " + path);
      const next = Array.isArray(value) ? String(raw).split("\n").map((v) => v.trim()).filter(Boolean) : typeof value === "number" ? Number(raw) : raw;
      const [section, field] = path.split(".");
      if (field) (patch[section] ??= {})[field] = next;
      else patch[section] = next;
    }
    await api("PUT", "settings", patch);
    setEdits({});
    return "Settings saved.";
  });
  return <div className="space-y-4">
    {groups.map((group) => <Section key={group} title={title(group)} about={
      group === "account" ? "Use one account per app. Save the ID and sync before choosing campaigns." :
      group === "writes" ? `Off validates only. Ask waits for review. Budget increases and removal of negatives added outside the app need approval even in Auto. WRITES_LIVE is ${state.writesLive ? "on" : "off, so all changes only validate"}.` :
      group === "budget" ? "Use the account currency. Shares add up to 1. A shift of 0.1 keeps each budget within 10% of both the day's opening amount and the live amount." :
      group === "promotion" ? "Use at least three distinct headlines and two descriptions. Safe copy allows competitor bids without using the term in headlines." : undefined}>
      <fieldset disabled={!!busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
        {fields.filter((f) => f.name === group).map(({ path, key, value }) => {
          const label = labels[path] ?? title(key);
          const change = (v: string | boolean) => setEdits((old) => editSetting(old, path, v));
          const shown = edits[path] ?? (Array.isArray(value) ? value.join("\n") : value);
          const options = group === "campaigns" ? state.campaigns.map((c) => [c.id, c.name + " · " + c.id]) :
            key === "testing_ad_group_id" ? state.groups.filter((g) => g.status === "ENABLED" && g.campaignId === (edits["campaigns.testing_campaign_id"] ?? state.settings.campaigns.testing_campaign_id)).map((g) => [g.id, g.name]) :
            choices[path]?.map((v) => [v, v]);
          const props = { value: String(shown), onChange: (e: { target: { value: string } }) => change(e.target.value) };
          if (typeof value === "boolean") return <label key={path} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!shown} onChange={(e) => change(e.target.checked)} />{label}</label>;
          return <label key={path} className="min-w-0 space-y-1 text-sm"><span>{label}</span>
            {options ? <select className="block h-9 w-full rounded-md border bg-background px-2" {...props}>
              {!choices[path] && <option value="">{group === "campaigns" ? "Choose campaign" : "First enabled group"}</option>}
              {options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select> : Array.isArray(value) || key === "product_context" ? <Textarea {...props} /> :
              <Input type={typeof value === "number" ? "number" : "text"} step="any" {...props} />}
          </label>;
        })}
      </fieldset>
    </Section>)}
    <Section title="Blocked terms" about="Only a person can edit this list. Use one name per line, up to four words. These terms cannot move to Winners.">
      <Textarea value={blocked ?? names(state.blocked)} onChange={(e) => setBlocked(e.target.value)} />
      <Button variant="outline" className="mt-2" disabled={!!busy || blocked == null} onClick={() => act("blocked", async () => {
        await api("PUT", "blocked-terms", { value: JSON.stringify(blocked?.split("\n").map((v) => v.trim()).filter(Boolean)) });
        setBlocked(null);
        return "Blocked terms saved.";
      })}>Save blocked terms</Button>
    </Section>
    <div className="sticky bottom-0 flex flex-wrap items-center gap-3 border-t bg-background py-3">
      <ConfirmButton disabled={!!busy || !Object.keys(edits).length} question={edits["writes.mode"] === "auto" ? "Allow automatic changes?" : "Save changes?"} onConfirm={save}>Save settings</ConfirmButton>
      <Note note={note} />
    </div>
  </div>;
}

function names(raw: string) {
  try {
    const list = JSON.parse(raw);
    return (list.terms ?? list).join("\n");
  } catch { return raw; }
}
