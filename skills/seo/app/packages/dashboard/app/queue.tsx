"use client";

import type { SeoMetrics } from "@app/core/seo/metrics";
import { ExternalLink, Loader2, PenLine, RefreshCw, Trash2, Upload, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { api, ConfirmButton, day, messageOf, Note, RunLog, Section, useAction, useRun, type Keyword, type State } from "./shared";

const STATUS: Record<string, [string, BadgeProps["variant"]]> = {
  pending: ["Waiting", "secondary"], generating: ["Writing", "info"], generated: ["Written, only here", "warning"],
  draft: ["Draft in the CMS", "warning"], published: ["On the site", "success"], failed: ["Failed", "destructive"],
};
const SENT = { off: "stay here until you send them", draft: "go to the CMS as drafts", live: "go live at once" } as const;

export function Queue({ state, reload }: { state: State; reload: () => Promise<void> }) {
  const { settings, keywords, counts } = state;
  const [open, setOpen] = useState<number | null>(null);
  const [runId, setRunId] = useState<number | null>(null);
  const [csv, setCsv] = useState("");
  const { busy, note, act } = useAction(reload);
  const run = useRun(runId, reload);
  const ready = state.missing.length === 0;
  const waiting = counts.pending ?? 0;
  const write = (path: string) => act("write", async () => { setRunId((await api<{ run: number }>("POST", path, {})).run); });

  return (
    <>
      {!ready ? <Section title="First, fill in Settings" about={`Still missing: ${state.missing.join(", ")}.`}><Button asChild size="sm"><a href="#settings">Open Settings</a></Button></Section> : null}
      <Numbers state={state} />
      <Section title="Keywords"
        about={<>New articles {settings.cms.type === "none" ? SENT.off : SENT[settings.publish]}. {settings.daily ? `The daily job writes ${settings.daily} a day.` : "The daily job is off."} An article costs about $0.15 to $0.20. <a className="underline underline-offset-4" href="#settings">Change</a></>}
        actions={<>
          {settings.cms.type !== "none" ? <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => act("check", async () => { const r = await api("POST", "cms/check", {}); return `${r.checked} looked up in the CMS, ${r.changed} changed.`; })}><RefreshCw className={busy === "check" ? "animate-spin" : ""} />Check the CMS</Button> : null}
          <Button size="sm" disabled={!ready || !waiting || busy !== null} onClick={() => write("write")}><PenLine />Write the next one</Button>
        </>}>
        <div className="space-y-4">
          <Note note={note} />
          {run ? <div className="rounded-md bg-muted/50 p-3"><p className="mb-2 flex justify-between gap-2 text-sm font-medium"><span className="min-w-0 break-words">{run.label}</span><button type="button" aria-label="Close" onClick={() => setRunId(null)}><X className="size-4" /></button></p><RunLog run={run} /></div> : null}
          {keywords.length ? (
            <ul className="divide-y rounded-md border">
              {keywords.map((k) => (
                <li key={k.id} className="p-3">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <div className="min-w-0 flex-1 basis-60">
                      <p className="break-words font-medium">{k.keyword}</p>
                      <p className="break-words text-sm text-muted-foreground">{k.title ?? `/${k.slug}`}{k.priority !== null ? ` · priority ${k.priority}` : ""}{k.article_at ? ` · ${day(k.article_at)}` : ""}</p>
                    </div>
                    <Badge variant={STATUS[k.status]?.[1]}>{k.status === "generating" ? <Loader2 className="mr-1 size-3 animate-spin" /> : null}{STATUS[k.status]?.[0] ?? k.status}</Badge>
                    <Actions k={k} ready={ready} busy={busy !== null} open={open === k.article_id} onOpen={() => setOpen(open === k.article_id ? null : k.article_id)} onWrite={() => write(`keywords/${k.id}/write`)}
                      onDelete={() => act("delete", async () => { const { inCms } = await api("DELETE", `keywords/${k.id}`); setOpen(null); return inCms ? `Deleted here. The post is still in ${inCms}.` : `"${k.keyword}" is deleted.`; })} />
                  </div>
                  {k.last_error || k.article_error ? <div className="mt-2"><Note note={{ ok: false, text: (k.last_error ?? k.article_error) as string }} /></div> : null}
                  {open !== null && open === k.article_id ? <Article k={k} state={state} reload={reload} /> : null}
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-muted-foreground">No keywords yet. Add some below.</p>}
          {keywords.length === 500 ? <p className="text-sm text-muted-foreground">Only 500 are shown.</p> : null}
        </div>
      </Section>
      <Section title="Add keywords" about="One per line. After a comma you can add the slug (the last part of the address), and after another one a priority: 1 is written first.">
        <Textarea aria-label="Keywords" rows={4} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder={"best trail running shoes\nhow to clean running shoes, clean-running-shoes, 1"} />
        <Button className="mt-3" size="sm" disabled={!csv.trim() || busy !== null} onClick={() => act("import", async () => {
          const r = await api<{ imported: number; skipped: number; unusable: string[] }>("POST", "keywords", { csv });
          setCsv(r.unusable.join("\n"));
          return `${r.imported} added${r.skipped ? `, ${r.skipped} were there already` : ""}.${r.unusable.length ? " The ones left in the box need a slug in Latin letters after a comma." : ""}`;
        })}><Upload />Add</Button>
      </Section>
    </>
  );
}

function Actions({ k, ready, busy, open, onOpen, onWrite, onDelete }: { k: Keyword; ready: boolean; busy: boolean; open: boolean; onOpen: () => void; onWrite: () => void; onDelete: () => void }) {
  return (
    <div className="flex items-center gap-1">
      {k.public_url ? <Button asChild variant="ghost" size="sm"><a href={k.public_url} target="_blank" rel="noreferrer"><ExternalLink />Site</a></Button> : null}
      {k.article_id !== null ? <Button variant="ghost" size="sm" aria-expanded={open} onClick={onOpen}>{open ? "Close" : "Read"}</Button> : null}
      {k.status === "pending" || k.status === "failed" ? <Button variant="ghost" size="sm" disabled={!ready || busy} onClick={onWrite}>{k.status === "failed" ? "Try again" : "Write"}</Button> : null}
      {k.status === "generated" ? <ConfirmButton variant="ghost" size="sm" disabled={!ready || busy} question="Replace this text?" onConfirm={onWrite}>Write again</ConfirmButton> : null}
      <ConfirmButton variant="ghost" size="sm" disabled={busy || k.status === "generating"} question="Delete it?" onConfirm={onDelete}><Trash2 /><span className="sr-only">Delete {k.keyword}</span></ConfirmButton>
    </div>
  );
}

function Article({ k, state, reload }: { k: Keyword; state: State; reload: () => Promise<void> }) {
  const [article, setArticle] = useState<any>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { busy, note, act } = useAction(reload);
  useEffect(() => { api("GET", `articles/${k.article_id}`).then(setArticle, (e) => setProblem(messageOf(e))); }, [k.article_id, k.article_at]);
  if (problem) return <div className="mt-3"><Note note={{ ok: false, text: problem }} /></div>;
  if (!article) return <p className="mt-3 text-sm text-muted-foreground">Loading…</p>;
  const cms = state.settings.cms.type;
  const connected = cms !== "none" && state.cms.missingSecrets.length === 0;
  const send = (action: string) => act(action, async () => (await api("POST", `articles/${k.article_id}/${action}`, {})).note);
  const copy = (text: string, what: string) => act("copy", async () => { await navigator.clipboard.writeText(text); return `${what} copied.`; });
  return (
    <div className="mt-3 rounded-md bg-muted/50 p-3 sm:p-4">
      <div className="flex flex-wrap gap-2">
        {connected && k.status === "generated" ? <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => send("draft")}>Send as a draft</Button> : null}
        {connected && (k.status === "generated" || k.status === "draft") ? <ConfirmButton size="sm" disabled={busy !== null} question="Put it on the site?" onConfirm={() => send("publish")}>Publish</ConfirmButton> : null}
        {connected && k.status === "published" ? <ConfirmButton size="sm" variant="outline" disabled={busy !== null} question="Take it off the site?" onConfirm={() => send("unpublish")}>Take off the site</ConfirmButton> : null}
        <Button size="sm" variant="outline" onClick={() => copy(article.markdown, "Markdown")}>Copy Markdown</Button>
        <Button size="sm" variant="outline" onClick={() => copy(article.html, "HTML")}>Copy HTML</Button>
      </div>
      {!connected ? <p className="mt-2 text-sm text-muted-foreground">{cms === "none" ? "Choose a CMS in Settings to publish from here." : `The CMS is not connected yet. Missing secrets: ${state.cms.missingSecrets.join(", ")}.`}</p> : null}
      <div className="mt-2"><Note note={note} /></div>
      <dl className="mt-3 space-y-1 text-sm">
        <Row name="Title">{article.title}</Row>
        <Row name="Description">{article.meta_description}</Row>
        <Row name="Excerpt">{article.excerpt}</Row>
      </dl>
      <div className="article mt-4 max-w-2xl break-words text-sm" dangerouslySetInnerHTML={{ __html: article.html }} />
    </div>
  );
}

const Row = ({ name, children }: { name: string; children: ReactNode }) => <div className="flex gap-2"><dt className="w-24 shrink-0 text-muted-foreground">{name}</dt><dd className="min-w-0 break-words">{children}</dd></div>;

function Numbers({ state }: { state: State }) {
  const [metrics, setMetrics] = useState<SeoMetrics | null>(null);
  const published = state.counts.published ?? 0;
  useEffect(() => { api<SeoMetrics>("GET", "metrics").then(setMetrics, () => {}); }, [published]);
  if (!metrics) return null;
  if (!metrics.property) {
    return <p className="text-sm text-muted-foreground">{metrics.error ? `Search Console: ${metrics.error}` : "Google Search Console is not connected, so impressions and clicks are not shown."}</p>;
  }
  const { site } = metrics;
  const cards: [string, number, string][] = [
    ["On the site", metrics.published, "articles from here"],
    ["Seen in Google", metrics.seen, "had an impression in 28 days"],
    ["Impressions", metrics.impressions, site ? `of ${site.impressions.toLocaleString()} for the whole site` : ""],
    ["Clicks", metrics.clicks, site ? `of ${site.clicks.toLocaleString()} for the whole site` : ""],
  ];
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {cards.map(([name, value, note]) => <div key={name} className="rounded-lg border bg-card p-4"><dt className="text-sm text-muted-foreground">{name}</dt><dd className="mt-1 text-2xl font-semibold tabular-nums">{value.toLocaleString()}</dd><dd className="text-xs text-muted-foreground">{note}</dd></div>)}
    </dl>
  );
}
