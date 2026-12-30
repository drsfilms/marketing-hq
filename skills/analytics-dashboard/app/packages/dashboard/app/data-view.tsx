"use client";

import type { Dataset } from "@app/core/types";
import { FileUp, Trash2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, ConfirmButton, Note, Section, useAction, type State } from "./shared";

const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = { number: "number", date: "date", text: "text", id: "identifier" } as const;

/** Text of a file. Google's and Excel's exports are not always UTF-8. */
async function textOf(file: File): Promise<string> {
  if (file.size > MAX_BYTES) throw new Error(`${file.name} is larger than 10 MB. Leave out columns or rows that no board needs.`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return new TextDecoder("windows-1252").decode(bytes); }
}

function Status({ on }: { on: boolean }) {
  return <Badge variant={on ? "success" : "secondary"}>{on ? "Connected" : "Not connected"}</Badge>;
}

export function DataView({ state, reload }: { state: State; reload: () => Promise<void> }) {
  const { busy, note, act } = useAction();
  const picker = useRef<HTMLInputElement>(null);
  const target = useRef<Dataset | null>(null);
  const [writes, setWrites] = useState(false);
  useEffect(() => {
    if (state.database) api<{ canWrite: boolean }>("GET", "database").then((x) => setWrites(x.canWrite), () => {});
  }, [state.database]);

  const choose = (dataset: Dataset | null) => { target.current = dataset; picker.current?.click(); };
  const upload = (file: File) => act("upload", async () => {
    const old = target.current;
    const csv = await textOf(file);
    const saved = old ? await api<Dataset>("PUT", `datasets/${old.id}`, { csv }) : await api<Dataset>("POST", "datasets", { name: file.name, csv });
    await reload();
    return `${saved.name}: ${saved.rows.toLocaleString("en-US")} rows ${old ? "in place of the old ones" : "imported"}.`;
  });

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <Section title="CSV files" about="From a sheet or an export of any tool. The first row holds the names of the columns. Up to 10 MB and 100,000 rows."
        actions={<Button size="sm" onClick={() => choose(null)} disabled={busy !== null}><FileUp />{busy === "upload" ? "Importing…" : "Upload a CSV"}</Button>}>
        <input ref={picker} type="file" accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values" className="hidden" aria-label="CSV file" onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void upload(file); }} />
        <Note note={note} />
        {state.datasets.length ? (
          <ul className="mt-3 divide-y">
            {state.datasets.map((dataset) => (
              <li key={dataset.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="break-words text-sm font-medium">{dataset.name}</p>
                    <p className="text-xs text-muted-foreground">{dataset.rows.toLocaleString("en-US")} rows, imported {new Date(dataset.updated_at).toLocaleDateString()}{dataset.boards.length ? `. Used by ${dataset.boards.join(", ")}` : ""}</p>
                  </div>
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => choose(dataset)} title="Puts the rows of a newer file in the place of these. Boards stay.">Replace</Button>
                    {dataset.boards.length ? null : <ConfirmButton size="sm" variant="ghost" question="Delete?" disabled={busy !== null} aria-label={`Delete ${dataset.name}`} onConfirm={() => void act("delete", async () => { await api("DELETE", `datasets/${dataset.id}`); await reload(); })}><Trash2 /></ConfirmButton>}
                  </div>
                </div>
                <ul className="flex flex-wrap gap-1.5">
                  {dataset.columns.map((column) => <li key={column.name} className="max-w-full truncate rounded border px-1.5 py-0.5 text-xs" title={column.note}>{column.name} <span className="text-muted-foreground">{TYPES[column.type]}</span></li>)}
                </ul>
                {dataset.columns.filter((column) => column.note && column.note !== "Empty").map((column) => <p key={column.name} className="text-xs text-amber-800 dark:text-amber-400">{column.name}: {column.note}</p>)}
              </li>
            ))}
          </ul>
        ) : <p className="text-sm text-muted-foreground">No file yet.</p>}
        {state.datasets.length && !state.boards.length ? <p className="mt-4 text-sm"><Link href="?view=new" className="font-medium underline underline-offset-4">Make a board</Link> from it.</p> : null}
      </Section>
      <Section title="Google Analytics and Search Console" actions={<Status on={state.google} />} about="One Google service account reads both. It can change nothing.">
        <Steps open={!state.google}>
          <li>In a Google Cloud project, turn on the Search Console API, the Google Analytics Data API and the Google Analytics Admin API.</li>
          <li>Make a service account without a role, and a JSON key for it.</li>
          <li>Add its address as a Viewer of the GA4 property, and as a Restricted user of the site in Search Console.</li>
          <li>Store the key as the app&apos;s <code>GOOGLE_CREDENTIALS</code> secret.</li>
        </Steps>
      </Section>
      <Section title="Database" actions={<Status on={state.database} />} about="Any Postgres database, for example the one of another app. The app reads tables and changes nothing.">
        {writes ? <p className="mb-3 text-sm text-amber-800 dark:text-amber-400">This login could also change data. The app never does, but a login that may only read is safer.</p> : null}
        <Steps open={!state.database}>
          <li>Make a login that may only read:
            <pre className="mt-1 overflow-x-auto rounded-md bg-muted p-3 text-xs">{"create role analytics_reader login password '…';\ngrant usage on schema public to analytics_reader;\ngrant select on all tables in schema public to analytics_reader;"}</pre>
          </li>
          <li>Store its connection string as the app&apos;s <code>SOURCE_DATABASE_URL</code> secret.</li>
        </Steps>
      </Section>
    </div>
  );
}

function Steps({ open, children }: { open: boolean; children: ReactNode }) {
  return <details open={open} className="text-sm"><summary className="cursor-pointer text-muted-foreground">How to connect</summary><ol className="mt-2 list-decimal space-y-1.5 pl-5">{children}</ol></details>;
}
