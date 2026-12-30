"use client";

import { COUNT, layoutOf, SOURCE_NAMES, type Board, type Field, type SourceKind, type Table, type TableFields } from "@app/core/types";
import { Save, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { api, ConfirmButton, messageOf, Note, Section, useAction, type State } from "./shared";

type Kind = Exclude<SourceKind, "sample">;
const KINDS: Kind[] = ["analytics", "search", "postgres", "csv"];
const TABLE: Record<Kind, string> = { analytics: "Property", search: "Site", postgres: "Table", csv: "File" };
const SHOWS = {
  A: "Day by day, calendar, weekdays, spread, each group by week, shares and bars.",
  B: "Day by day, calendar, weekdays and spread. Choose a group to also see shares, bars and weeks.",
  C: "The total, shares and bars. Without a date there is nothing over time.",
};

function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: (id: string) => ReactNode }) {
  const id = useId();
  return <div className="min-w-0 space-y-1.5"><Label htmlFor={id}>{label}</Label>{children(id)}{hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}</div>;
}

function Select({ id, value, onChange, options, none }: { id: string; value: string; onChange: (value: string) => void; options: [string, string][]; none?: string }) {
  return (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
      {none !== undefined ? <option value="">{none}</option> : null}
      {value && !options.some(([key]) => key === value) ? <option value={value}>{value} (not there any more)</option> : null}
      {options.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select>
  );
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A good first choice, so that a board is a few clicks away. */
function guess({ fields, countable }: TableFields) {
  const of = (type: string) => fields.filter((field) => field.type === type);
  return { measure: of("number")[0]?.name ?? (countable ? COUNT : ""), date: of("date")[0]?.name ?? "", group: of("text")[0]?.name ?? "" };
}

export function BoardForm({ state, reload, board }: { state: State; reload: () => Promise<void>; board?: Board }) {
  const router = useRouter();
  const { busy, note, act } = useAction();
  const ready: Record<Kind, boolean> = { analytics: state.google, search: state.google, postgres: state.database, csv: state.datasets.length > 0 };
  const [source, setSource] = useState<Kind | "">((board?.source as Kind) ?? KINDS.find((kind) => ready[kind]) ?? "");
  const [table, setTable] = useState(board?.table ?? "");
  const [spec, setSpec] = useState({ measure: board?.measure ?? "", date: board?.date ?? "", group: board?.group ?? "" });
  const [name, setName] = useState(board?.name ?? "");
  const [tables, setTables] = useState<Table[] | null>(null);
  const [info, setInfo] = useState<TableFields | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!source) return;
    const stop = new AbortController();
    setTables(null);
    setError(null);
    api<Table[]>("GET", `tables/${source}`, undefined, stop.signal).then((next) => {
      setTables(next);
      setTable((now) => now || (next.length === 1 ? next[0]!.id : ""));
    }, (e) => { if (!stop.signal.aborted) setError(messageOf(e)); });
    return () => stop.abort();
  }, [source]);
  useEffect(() => {
    setInfo(null);
    if (!source || !table) return;
    const stop = new AbortController();
    setError(null);
    api<TableFields>("GET", `fields/${source}?table=${encodeURIComponent(table)}`, undefined, stop.signal).then((next) => {
      setInfo(next);
      setSpec((now) => (now.measure ? now : guess(next)));
    }, (e) => { if (!stop.signal.aborted) setError(messageOf(e)); });
    return () => stop.abort();
  }, [source, table]);

  const clear = () => setSpec({ measure: "", date: "", group: "" });
  const pick = (types: string[], ok: (field: Field) => boolean = () => true): [string, string][] => (info?.fields ?? []).filter((f) => types.includes(f.type) && ok(f)).map((f) => [f.name, f.label]);
  const label = (field: string) => info?.fields.find((f) => f.name === field)?.label ?? field;
  const measures: [string, string][] = [...pick(["number"]), ...(info?.countable ? [[COUNT, "Number of rows"] as [string, string]] : [])];
  const suggested = spec.measure ? capital( `${spec.measure === COUNT ? "Rows" : label(spec.measure)}${spec.group ? ` by ${label(spec.group).toLowerCase()}` : ""}`) : "";
  const complete = Boolean(source && table && spec.measure && (spec.date || spec.group));

  const save = () => act("save", async () => {
    const body = { ...spec, name, source, table };
    const saved = board ? await api<Board>("PUT", `boards/${board.id}`, body) : await api<Board>("POST", "boards", body);
    await reload();
    router.push(`?board=${saved.id}`);
  });
  const remove = () => act("delete", async () => {
    await api("DELETE", `boards/${board!.id}`);
    await reload();
    router.push("/");
  });

  return (
    <form className="mx-auto max-w-3xl space-y-5" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <Section title={board ? "Change this board" : "New board"} about="A board adds up one thing. The app chooses its charts from the date and the group.">
        <div className="space-y-5">
          <fieldset>
            <legend className="text-sm font-medium leading-none">Where the numbers are</legend>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {KINDS.map((kind) => (
                <label key={kind} className={cn("flex items-start gap-3 rounded-md border p-3 text-sm", source === kind && "border-foreground", ready[kind] ? "cursor-pointer" : "text-muted-foreground")}>
                  <input type="radio" name="source" className="mt-0.5 accent-emerald-500" value={kind} checked={source === kind} disabled={!ready[kind]} onChange={() => { setSource(kind); setTable(""); clear(); }} />
                  <span className="min-w-0"><span className="font-medium">{SOURCE_NAMES[kind]}</span>
                    {ready[kind] ? null : <span className="block text-xs">{kind === "csv" ? "No file yet. " : "Not connected. "}<Link href="?view=data" className="underline underline-offset-4">{kind === "csv" ? "Upload one" : "How to connect"}</Link></span>}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {source && !error && !tables ? <p className="text-sm text-muted-foreground">Asking what is there…</p> : null}
          {source && tables ? (
            <Row label={TABLE[source]} hint={tables.length ? undefined : source === "postgres" ? "This login can read no table." : "The Google account sees none. Add its address to the property or the site."}>
              {(id) => <Select id={id} value={table} none={table ? undefined : "Choose…"} onChange={(value) => { setTable(value); clear(); }} options={tables.map((t) => [t.id, t.about ? `${t.name} (${t.about})` : t.name])} />}
            </Row>
          ) : null}
          {info ? (
            <>
              <div className="grid gap-4 sm:grid-cols-3">
                <Row label="Add up" hint={measures.length === 1 && spec.measure === COUNT ? "There is no column with numbers, so the rows are counted." : undefined}>
                  {(id) => <Select id={id} value={spec.measure} none={spec.measure ? undefined : "Choose…"} options={measures} onChange={(measure) => setSpec((now) => {
                    const only = info.fields.find((f) => f.name === now.group)?.only;
                    return { ...now, measure, group: only && !only.includes(measure) ? "" : now.group };
                  })} />}
                </Row>
                <Row label="Date">{(id) => <Select id={id} value={spec.date} none={info.countable ? "No date" : undefined} options={pick(["date"])} onChange={(date) => setSpec((now) => ({ ...now, date }))} />}</Row>
                <Row label="Group by" hint="Best with few different values, such as a channel or a plan.">{(id) => <Select id={id} value={spec.group} none="No group" options={pick(["text", "id"], (f) => !f.only || f.only.includes(spec.measure))} onChange={(group) => setSpec((now) => ({ ...now, group }))} />}</Row>
              </div>
              <Row label="Name">{(id) => <Input id={id} value={name} maxLength={120} placeholder={suggested} onChange={(e) => setName(e.target.value)} />}</Row>
              <p className="rounded-md bg-muted px-3 py-2 text-sm">{complete ? <><span className="font-medium">You will see: </span>{SHOWS[layoutOf({ date: spec.date || null, group: spec.group || null })]}</> : "Choose a date column, a group, or both."}</p>
            </>
          ) : table && !error ? <p className="text-sm text-muted-foreground">Reading the columns…</p> : null}
          {error ? <Note note={{ ok: false, text: error }} /> : null}
          {!KINDS.some((kind) => ready[kind]) ? <p className="text-sm">There is no data yet. <Link href="?view=data" className="font-medium underline underline-offset-4">Add your data</Link> first.</p> : null}
        </div>
      </Section>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={!complete || !info || busy !== null}><Save />{busy === "save" ? "Saving…" : "Save board"}</Button>
        {board ? <ConfirmButton type="button" variant="outline" question="Press again to delete" onConfirm={() => void remove()} disabled={busy !== null}><Trash2 />Delete</ConfirmButton> : null}
        <Note note={note} />
      </div>
    </form>
  );
}
