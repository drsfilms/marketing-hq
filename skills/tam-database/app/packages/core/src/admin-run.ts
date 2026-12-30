import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { projectRoot } from "./config";

// The admin commands of packages/jobs, started over HTTP (/api/admin/run, scripts/admin.mjs in the skill) next to the
// database, the storage bucket and the keys. One runs at a time. Its output is kept in memory until the server stops.

export const ADMIN_SCRIPTS = ["admin", "import", "enrich", "crm", "openers", "factors", "audiences", "trial", "instagram", "saas-revenue"];

interface Run { id: string; command: string; startedAt: string; done: boolean; code: number | null; output: string; dropped: number; child: ChildProcess; finished: Promise<void> }
interface State { runs: Map<string, Run>; requests: number }
// Next builds each route on its own, so what they share lives on globalThis.
const state: State = ((globalThis as { __adminRuns?: State }).__adminRuns ??= { runs: new Map(), requests: 0 });

const KEEP_RUNS = 10;
const MAX_OUTPUT = 1_000_000; // characters; the start of a longer output is dropped
const MAX_HOURS = 6;
const UPLOADS = join(tmpdir(), "tam-uploads");
export const MAX_UPLOAD_BYTES = 95_000_000; // Cloudflare refuses a request over 100 MB

export class AdminError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

/** Work that must not be cut off: the server says so in /api/busy, and the container stays up. */
export const isBusy = (): boolean => state.requests > 0 || [...state.runs.values()].some((r) => !r.done);

export async function whileBusy<T>(work: () => Promise<T>): Promise<T> {
  state.requests++;
  try { return await work(); } finally { state.requests--; }
}

export function startRun(script: unknown, args: unknown): Run {
  if (typeof script !== "string" || !ADMIN_SCRIPTS.includes(script)) throw new AdminError(`script must be one of ${ADMIN_SCRIPTS.join(", ")}`);
  if (!Array.isArray(args) || args.length > 100 || args.some((a) => typeof a !== "string" || a.length > 5000 || a.includes("\0"))) throw new AdminError("args must be a list of up to 100 texts");
  (args as string[]).forEach((a, i, all) => {
    const path = a.startsWith("--file=") ? a.slice(7) : all[i - 1] === "--file" ? a : null;
    if (path !== null && !normalize(path).startsWith(UPLOADS + "/")) throw new AdminError(`${path}: upload the file first and pass the path you get back`);
  });
  const running = [...state.runs.values()].find((r) => !r.done);
  if (running) throw new AdminError(`"${running.command}" is still running (${running.id}). Wait for it.`, 409);

  const root = projectRoot();
  const child = spawn(process.execPath, ["--import", "tsx", join(root, "packages/jobs/src", `${script}.ts`), ...(args as string[])], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  const run: Run = { id: randomUUID(), command: [script, ...(args as string[])].join(" ").slice(0, 300), startedAt: new Date().toISOString(), done: false, code: null, output: "", dropped: 0, child, finished: Promise.resolve() };
  const add = (text: string) => {
    run.output += text;
    const over = run.output.length - MAX_OUTPUT;
    if (over > 0) { run.output = run.output.slice(over); run.dropped += over; }
  };
  for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", add);
  const timer = setTimeout(() => { add(`\nStopped after ${MAX_HOURS} hours.\n`); child.kill(); }, MAX_HOURS * 3600_000);
  timer.unref();
  run.finished = new Promise((resolve) => {
    const end = (code: number | null, why?: string) => {
      if (run.done) return;
      clearTimeout(timer);
      if (why) add(`\n${why}\n`);
      run.done = true;
      run.code = code ?? 1;
      resolve();
    };
    child.on("error", (e) => end(1, e.message));
    child.on("close", (code, signal) => end(code, signal ? `Stopped by ${signal}.` : undefined));
  });
  state.runs.set(run.id, run);
  for (const [id, r] of state.runs) if (state.runs.size > KEEP_RUNS && r.done) state.runs.delete(id);
  return run;
}

export function getRun(id: string): Run {
  const run = state.runs.get(id);
  if (!run) throw new AdminError("no such run. The app may have restarted since: look at the result in the database before you start it again", 404);
  return run;
}

/** The run as it is now, or after up to `waitMs` when it is not done, with the output from character `from` on. */
export async function readRun(run: Run, from = 0, waitMs = 0) {
  if (!run.done && waitMs > 0) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([run.finished, new Promise((r) => { timer = setTimeout(r, waitMs); })]);
    clearTimeout(timer);
  }
  return { id: run.id, command: run.command, startedAt: run.startedAt, done: run.done, code: run.code, output: run.output.slice(Math.max(0, from - run.dropped)), next: run.dropped + run.output.length };
}

/** Keeps an uploaded file on the container's disk for the next command. Its folder is the only place file arguments may point to. */
export async function saveUpload(name: string, body: ReadableStream<Uint8Array>): Promise<{ path: string; bytes: number }> {
  const safe = name.split(/[\\/]/).pop()!.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "").slice(-120);
  if (!safe) throw new AdminError("the file needs a name");
  mkdirSync(UPLOADS, { recursive: true });
  const dir = mkdtempSync(join(UPLOADS, "f-"));
  let bytes = 0;
  const count = new Transform({ transform(chunk: Buffer, _enc, next) {
    bytes += chunk.length;
    next(bytes > MAX_UPLOAD_BYTES ? new AdminError("the file is over 95 MB. Save it as CSV without the columns you do not need, or split it", 413) : null, chunk);
  } });
  const path = join(dir, safe);
  try {
    await pipeline(Readable.fromWeb(body as never), count, createWriteStream(path));
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return { path, bytes };
}
