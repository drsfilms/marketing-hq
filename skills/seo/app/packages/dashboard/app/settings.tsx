"use client";

import type { Settings } from "@app/core/seo/settings";
import { Save } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { api, Note, Section, useAction, type State } from "./shared";

const COUNTRIES = ["us", "gb", "ca", "au", "nz", "ie", "za", "in", "sg", "hk", "jp", "kr", "id", "ae", "de", "at", "ch", "fr", "be", "nl", "es", "pt", "it", "pl", "se", "no", "dk", "fi", "br", "mx"];
const LANGUAGES = ["en", "es", "fr", "de", "it", "pt", "nl", "sv", "da", "no", "fi", "pl", "ja", "ko", "zh-CN", "zh-TW", "id", "ar", "hi"];
const name = (type: "region" | "language", code: string) => new Intl.DisplayNames(["en"], { type }).of(type === "region" ? code.toUpperCase() : code) ?? code;

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: (id: string) => ReactNode }) {
  const id = useId();
  return <div className="space-y-1.5"><Label htmlFor={id}>{label}</Label>{children(id)}{hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}</div>;
}

export function SettingsForm({ state, reload }: { state: State; reload: () => Promise<void> }) {
  const [form, setForm] = useState<Settings>(state.settings);
  const saved = useRef(state.settings);
  const { busy, note, setNote, act } = useAction(reload);
  // Saved somewhere else (the terminal): taken over unless this form has changes of its own.
  useEffect(() => {
    setForm((f) => (JSON.stringify(f) === JSON.stringify(saved.current) ? state.settings : f));
    saved.current = state.settings;
  }, [state.settings]);
  const dirty = JSON.stringify(form) !== JSON.stringify(state.settings);

  const set = <K extends "client" | "content" | "market" | "cms" | "refresh">(group: K, key: keyof Settings[K], value: unknown) => {
    setNote(null);
    setForm((f) => ({ ...f, [group]: { ...f[group], [key]: value } }));
  };
  const top = (key: "publish" | "daily" | "searchConsoleSite", value: unknown) => { setNote(null); setForm((f) => ({ ...f, [key]: value }) as Settings); };
  const field = (key: keyof Settings["cms"]["fields"], label: string) => <Field label={label}>{(id) => <Input id={id} value={form.cms.fields[key]} onChange={(e) => set("cms", "fields", { ...form.cms.fields, [key]: e.target.value })} />}</Field>;
  const select = (id: string, value: string, onChange: (v: string) => void, options: [string, string][]) => (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
      {options.some(([v]) => v === value) ? null : <option value={value}>{value}</option>}
      {options.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
    </select>
  );
  const number = (id: string, value: number, onChange: (v: string) => void) => <Input id={id} inputMode="numeric" value={String(value)} onChange={(e) => onChange(e.target.value)} />;

  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void act("save", async () => { const s = await api<Settings>("PUT", "settings", form); saved.current = s; setForm(s); return "Saved."; }); }}>
      <Section title="The brand">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">{(id) => <Input id={id} value={form.client.name} onChange={(e) => set("client", "name", e.target.value)} />}</Field>
          <Field label="Website">{(id) => <Input id={id} type="url" value={form.client.siteUrl} placeholder="https://example.com" onChange={(e) => set("client", "siteUrl", e.target.value)} />}</Field>
          <Field label="Readers" hint="Who the articles are for, and what they care about.">{(id) => <Textarea id={id} rows={3} value={form.client.audience} onChange={(e) => set("client", "audience", e.target.value)} />}</Field>
          <Field label="Voice" hint="How the brand sounds.">{(id) => <Textarea id={id} rows={3} value={form.client.brandVoice} onChange={(e) => set("client", "brandVoice", e.target.value)} />}</Field>
          <Field label="Country of the Google results">{(id) => select(id, form.market.country, (v) => set("market", "country", v), COUNTRIES.map((c) => [c, name("region", c)]))}</Field>
          <Field label="Language of the articles">{(id) => select(id, form.market.language, (v) => set("market", "language", v), LANGUAGES.map((c) => [c, name("language", c)]))}</Field>
        </div>
      </Section>
      <Section title="The articles">
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Words">{(id) => number(id, form.content.wordCount, (v) => set("content", "wordCount", v))}</Field>
          <Field label="Call to action" hint="Added below every article.">{(id) => <Input id={id} value={form.content.ctaText} placeholder="See how it works" onChange={(e) => set("content", "ctaText", e.target.value)} />}</Field>
          <Field label="Its link">{(id) => <Input id={id} type="url" value={form.content.ctaUrl} placeholder="https://example.com/start" onChange={(e) => set("content", "ctaUrl", e.target.value)} />}</Field>
        </div>
      </Section>
      <Section title="Where they go">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="CMS" hint={form.cms.type === state.settings.cms.type && state.cms.missingSecrets.length ? `Not connected yet. Missing secrets: ${state.cms.missingSecrets.join(", ")}.` : undefined}>
            {(id) => select(id, form.cms.type, (v) => set("cms", "type", v), [["none", "None: articles stay here"], ["ghost", "Ghost"], ["wordpress", "WordPress"], ["strapi", "Strapi 5"]])}
          </Field>
          <Field label="When an article is written">{(id) => select(id, form.publish, (v) => top("publish", v), [["off", "Keep it here, I send it myself"], ["draft", "Send it to the CMS as a draft"], ["live", "Publish it on the site at once"]])}</Field>
          {form.cms.type === "strapi" ? <>
            <Field label="Collection" hint="Its plural API name, for example articles.">{(id) => <Input id={id} value={form.cms.collection} onChange={(e) => set("cms", "collection", e.target.value)} />}</Field>
            <Field label="Type of the body field">{(id) => select(id, form.cms.bodyFormat, (v) => set("cms", "bodyFormat", v), [["blocks", "Rich text (Blocks)"], ["markdown", "Rich text (Markdown)"], ["html", "HTML editor"]])}</Field>
            <Field label="Address of an article" hint="Strapi does not know it. Write {slug} where the slug goes.">{(id) => <Input id={id} value={form.cms.publicUrlPattern} placeholder="https://example.com/blog/{slug}" onChange={(e) => set("cms", "publicUrlPattern", e.target.value)} />}</Field>
            {field("title", "Field for the title")}{field("slug", "Field for the slug")}{field("body", "Field for the body")}{field("excerpt", "Field for the excerpt (can be empty)")}{field("metaDescription", "Field for the description (can be empty)")}
          </> : null}
        </div>
      </Section>
      <Section title="What runs by itself" about="Every day at noon and at 6 AM, New York time.">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="New articles a day" hint="0 turns it off. At most 10. Each costs about $0.15 to $0.20.">{(id) => number(id, form.daily, (v) => top("daily", v))}</Field>
          <Field label="Articles on the site">{(id) => select(id, form.refresh.mode, (v) => set("refresh", "mode", v), [["off", "Do not check them"], ["report", "Check them, change nothing"], ["write", "Rewrite the ones that need it"]])}</Field>
          <Field label="Checked per day">{(id) => number(id, form.refresh.batch, (v) => set("refresh", "batch", v))}</Field>
          <Field label="Days before one is rewritten again">{(id) => number(id, form.refresh.minAgeDays, (v) => set("refresh", "minAgeDays", v))}</Field>
          <Field label="Too thin below this many words">{(id) => number(id, form.refresh.thinWords, (v) => set("refresh", "thinWords", v))}</Field>
          <Field label="Search Console property" hint={state.google ? "Empty: the one that covers the website." : "Google is not connected (the GOOGLE_CREDENTIALS secret)."}>{(id) => <Input id={id} value={form.searchConsoleSite} placeholder="sc-domain:example.com" onChange={(e) => top("searchConsoleSite", e.target.value)} />}</Field>
        </div>
      </Section>
      <div className="sticky bottom-0 flex flex-wrap items-center gap-3 border-t bg-background py-3">
        <Button type="submit" disabled={!dirty || busy !== null}><Save />Save</Button>
        {note ? <Note note={note} /> : dirty ? <p className="text-sm text-muted-foreground">Not saved yet.</p> : null}
      </div>
    </form>
  );
}
