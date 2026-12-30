"use client";

import { Database, Plus } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";

import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { BoardForm } from "./board-form";
import { BoardView } from "./board-view";
import { DataView } from "./data-view";
import { api, messageOf, Note, type State } from "./shared";

export default function Page() {
  return <Suspense><Analytics /></Suspense>;
}

function Analytics() {
  const query = useSearchParams();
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
  useEffect(() => { void load(); }, [load]);

  const view = query.get("view") ?? "board";
  const boards = state?.boards ?? [];
  const asked = query.get("board");
  const id = asked ?? (boards[0] ? String(boards[0].id) : "sample");
  const board = boards.find((b) => String(b.id) === id);
  const active = (yes: boolean) => ({ "aria-current": yes ? ("page" as const) : undefined });
  const tab = "-mb-px max-w-60 shrink-0 truncate border-b-2 px-3 py-2 text-sm font-medium";
  const tabOf = (yes: boolean) => cn(tab, yes ? "border-foreground" : "border-transparent text-muted-foreground hover:text-foreground");

  return (
    <div className="w-full px-4 pb-16 sm:px-6">
      <header className="flex items-center justify-between gap-3 py-4">
        <h1 className="text-lg font-semibold"><Link href="/">Analytics</Link></h1>
        <div className="flex gap-2">
          <Link href="?view=data" {...active(view === "data")} className={cn(buttonVariants({ variant: view === "data" ? "secondary" : "outline", size: "sm" }))}><Database />Data</Link>
          <Link href="?view=new" {...active(view === "new")} className={cn(buttonVariants({ size: "sm" }))}><Plus />New board</Link>
        </div>
      </header>
      {state ? (
        <nav className="mb-5 flex gap-1 overflow-x-auto border-b" aria-label="Boards">
          {boards.map((b) => {
            const here = (view === "board" || view === "edit") && String(b.id) === id;
            return <Link key={b.id} href={`?board=${b.id}`} title={b.name} {...active(here)} className={tabOf(here)}>{b.name}</Link>;
          })}
          {boards.length === 0 || id === "sample" ? <Link href="?board=sample" {...active(view === "board" && id === "sample")} className={tabOf(view === "board" && id === "sample")}>Sample board</Link> : null}
        </nav>
      ) : null}
      <main>
        {error ? <Note note={{ ok: false, text: error }} /> : null}
        {!state ? (error ? null : <p className="text-sm text-muted-foreground">Loading…</p>)
          : view === "data" ? <DataView state={state} reload={load} />
          : view === "new" ? <BoardForm key="new" state={state} reload={load} />
          : view === "edit" && board ? <BoardForm key={board.id} state={state} reload={load} board={board} />
          : <BoardView key={id} id={id} start={query.get("start")} end={query.get("end")} state={state} />}
      </main>
    </div>
  );
}
