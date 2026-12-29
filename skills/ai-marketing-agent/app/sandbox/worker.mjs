// Runs ONE Slack request inside the thread's sandbox.
//
// 1. GET  worker/job  -> prompt, handbook, settings, which stored files there are
// 2. GET  worker/stored/{brain,workspace,session}:
//      brain      -> $HOME/brain      (long-term memory shared by every thread)
//      workspace  -> /root/work/<thread>  (this thread's files)
//      session    -> Claude Code session file, so a follow-up resumes the conversation
// 3. run Claude Code (Agent SDK). Its model requests go to the app, which passes them on within the
//    spending limit; `tools` is its way to outside services. There is no key in this sandbox.
// 4. POST worker/event (steps + heartbeat; reply can say cancel), worker/file per outbox file
// 5. PUT workspace + session, POST worker/done with the answer and the brain patch
//    (the app merges brain changes under a lock, so parallel runs do not clobber it)
//
// Each run has its own HOME (/root/runs/<run>/home), so runs never share ~/.claude, sessions or the brain copy.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { summarize } from "./steps.mjs";
import { fileURLToPath } from "node:url";

// the agent checks its card file with this before it finishes (see the handbook)
const UI_CHECK = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui-check.mjs");
const UI_FILE = "ui.json";

/** The agent's card, from ./outbox/ui.json. Returns { ui } (a checked spec), { issues } or {}. */
async function readUi(outbox) {
  const file = path.join(outbox, UI_FILE);
  if (!fs.existsSync(file)) return {};
  try {
    const { parseSpec, checkSpec } = await import("./ui-spec.mjs");
    const parsed = parseSpec(fs.readFileSync(file, "utf8"));
    if (parsed.issues) return { issues: parsed.issues };
    const r = checkSpec(parsed.spec);
    return r.ok ? { ui: parsed.spec } : { issues: r.issues };
  } catch (e) {
    return { issues: [`the card could not be checked: ${e.message}`] };
  }
}

const { RUN_ID, RUN_TOKEN } = process.env;
const APP = process.env.APP_URL || "http://app.internal/sandbox"; // answered by the app, only for sandboxes
const WORK_ROOT = process.env.WORK_ROOT || "/root";
const log = (...a) => console.log(new Date().toISOString(), ...a);
const MAX_FILE = 20 * 1024 * 1024;
const MAX_TGZ = 60 * 1024 * 1024;
const MAX_BRAIN_PATCH = 15 * 1024 * 1024;

async function send(p, { method = "POST", body, type = "application/json" } = {}) {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(`${APP}/worker/${p}`, { method, headers: { "x-run-token": RUN_TOKEN, "x-run-id": RUN_ID, "content-type": type }, body, signal: AbortSignal.timeout(300_000) });
      const b = Buffer.from(await r.arrayBuffer());
      if (r.ok) return b;
      if (r.status === 404 && method === "GET") return null;
      throw Object.assign(new Error(`${p} ${r.status}: ${b.toString("utf8").slice(0, 200)}`), { fatal: r.status < 500, fenced: r.status === 401 || r.status === 409 });
    } catch (e) {
      if (e.fatal || i === 4) throw e;
    }
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
}
const api = async (p, body, method = "POST") => {
  const b = await send(p, { method, body: method === "GET" ? undefined : JSON.stringify(body) });
  return b?.length ? JSON.parse(b) : {};
};
const getStored = (what) => send(`stored/${what}`, { method: "GET" });
const putStored = (what, buf) => send(`stored/${what}`, { method: "PUT", body: buf, type: "application/gzip" });

const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, "_");

/** Is this pid a worker of ours? (A pid file can outlive its process, and the number can be reused.) */
function isWorker(pid) {
  try {
    if (fs.existsSync(`/proc/${pid}/cmdline`)) return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("worker.mjs");
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).includes("worker.mjs");
  } catch {
    return false;
  }
}

/**
 * One worker per thread folder in this sandbox. If an earlier worker for the thread is still alive
 * (the app gave up on its run and started this one), stop it and everything it started
 * before this run touches the folder. Workers are started as process-group leaders, so the group
 * is the worker, Claude Code and its tools.
 */
function takeThread(pidFile) {
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  let old = 0;
  try {
    old = Number(fs.readFileSync(pidFile, "utf8").trim());
  } catch {}
  if (Number.isInteger(old) && old > 1 && old !== process.pid && isWorker(old)) {
    log("stopping the earlier worker of this thread", old);
    for (const target of [-old, old]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {}
    }
    const until = Date.now() + 5000;
    while (Date.now() < until && isWorker(old)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  fs.writeFileSync(pidFile, String(process.pid));
}

function releaseThread(pidFile) {
  try {
    if (fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) fs.rmSync(pidFile, { force: true });
  } catch {}
}
const sessionFile = (home, cwd, id) => path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`);

function untgz(buf, dir) {
  const f = path.join(dir, "..", `.in-${crypto.randomUUID()}.tgz`);
  fs.writeFileSync(f, buf);
  try {
    execFileSync("tar", ["-xzf", f, "-C", dir]);
  } finally {
    fs.rmSync(f, { force: true });
  }
}

function tgz(dir, excludes = []) {
  const f = path.join(dir, "..", `.out-${crypto.randomUUID()}.tgz`);
  execFileSync("tar", ["-czf", f, ...excludes.map((e) => `--exclude=${e}`), "-C", dir, "."]);
  const b = fs.readFileSync(f);
  fs.rmSync(f, { force: true });
  return b;
}

/** path -> sha1 of every file under dir */
function snapshot(dir) {
  const out = new Map();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== ".venv" && e.name !== "__pycache__") walk(p);
      } else if (e.isFile()) out.set(path.relative(dir, p), crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex"));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

function listFiles(dir, limit = 400) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (out.length >= limit) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!["node_modules", ".venv", "__pycache__", ".git"].includes(e.name)) walk(p);
      } else if (e.isFile()) out.push({ path: path.relative(dir, p), size: fs.statSync(p).size });
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}


async function main() {
  const job = await api("job", null, "GET");
  const { run, thread, settings } = job;
  log("job", run.id, "thread", thread.key);

  // per-run HOME: own ~/.claude, own brain copy
  const runDir = path.join(WORK_ROOT, "runs", safe(run.id));
  const home = path.join(runDir, "home");
  const brainDir = path.join(home, "brain");
  fs.mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  // the app seeds the brain the first time
  const brainTgz = await getStored("brain");
  if (brainTgz) untgz(brainTgz, brainDir);
  for (const d of ["notes", "scripts", "skills"]) fs.mkdirSync(path.join(brainDir, d), { recursive: true });
  if (!fs.existsSync(path.join(brainDir, "CLAUDE.md"))) fs.writeFileSync(path.join(brainDir, "CLAUDE.md"), "# Memory\n");
  const brainBefore = snapshot(brainDir);
  const brainBase = new Map();
  for (const p of brainBefore.keys()) {
    const fp = path.join(brainDir, p);
    if (/\.(md|txt|csv|json|ya?ml)$/i.test(p) && fs.statSync(fp).size < 2 * 1024 * 1024) brainBase.set(p, fs.readFileSync(fp).toString("base64"));
  }

  // the brain's own skills
  for (const s of fs.readdirSync(path.join(brainDir, "skills"))) fs.symlinkSync(path.join(brainDir, "skills", s), path.join(home, ".claude", "skills", s));

  // this thread's work folder, always restored from storage (another sandbox may have run it last)
  const cwd = path.join(WORK_ROOT, "work", safe(thread.key));
  const pidFile = path.join(WORK_ROOT, "work", `.${safe(thread.key)}.pid`);
  takeThread(pidFile);
  fs.rmSync(cwd, { recursive: true, force: true });
  fs.mkdirSync(cwd, { recursive: true });
  const ws = job.stored.workspace ? await getStored("workspace") : null;
  if (ws) untgz(ws, cwd);
  for (const d of ["inbox", "outbox"]) fs.mkdirSync(path.join(cwd, d), { recursive: true });
  for (const f of fs.readdirSync(path.join(cwd, "outbox"))) fs.rmSync(path.join(cwd, "outbox", f), { recursive: true, force: true });
  for (const f of job.inbox || []) fs.writeFileSync(path.join(cwd, "inbox", safe(f.name)), Buffer.from(f.data, "base64"));

  let resume;
  if (thread.sessionId) {
    const sess = job.stored.session ? await getStored("session") : null;
    if (sess) {
      const sf = sessionFile(home, cwd, thread.sessionId);
      fs.mkdirSync(path.dirname(sf), { recursive: true });
      fs.writeFileSync(sf, zlib.gunzipSync(sess));
      resume = thread.sessionId;
    }
  }

  const childEnv = { ...process.env, HOME: home };
  for (const k of ["RUN_TOKEN", "RUN_ID"]) delete childEnv[k];
  Object.assign(childEnv, {
    ANTHROPIC_BASE_URL: APP,
    ANTHROPIC_API_KEY: "local", // the app has the key
    ANTHROPIC_DEFAULT_HAIKU_MODEL: settings.smallModel,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    IS_SANDBOX: "1",
    API_TIMEOUT_MS: "600000",
    BASH_DEFAULT_TIMEOUT_MS: "300000",
    BASH_MAX_TIMEOUT_MS: "600000",
    UI_CHECK,
  });

  const abort = new AbortController();
  let stepCount = 0;
  let pending = [];
  let cancelled = false;
  // fenced: the app ended this run on its side (401 / 409). Another run of the thread may
  // start, so this worker stops at once and saves nothing.
  let fenced = false;
  const stopNow = () => abort.abort();
  const onFenced = (e) => {
    if (!e?.fenced || fenced) return false;
    fenced = true;
    log("the app ended this run:", e.message);
    stopNow();
    return true;
  };
  const onReply = (r) => {
    if (r?.cancel && !cancelled) {
      cancelled = true;
      stopNow();
    }
  };
  const flush = async () => {
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    try {
      onReply(await api("event", { type: "steps", steps: batch }));
    } catch (e) {
      if (!onFenced(e)) log("event failed", e.message);
    }
  };
  const beat = setInterval(() => api("event", { type: "heartbeat" }).then(onReply, (e) => onFenced(e) || log("heartbeat failed", e.message)), 20_000);
  const flusher = setInterval(flush, 2500);
  const deadline = setTimeout(() => {
    log("run timeout");
    stopNow();
  }, settings.timeoutMin * 60_000);

  const brainMd = fs.readFileSync(path.join(brainDir, "CLAUDE.md"), "utf8").slice(0, 40_000);
  const append = `${job.handbook}\n\n# Your memory (~/brain/CLAUDE.md, as of the start of this run)\n\n${brainMd}`;

  const runAgent = async (prompt, resumeId) => {
    let result = null;
    let sessionId = resumeId || null;
    lastSession = resumeId || lastSession;
    const q = query({
      prompt,
      options: {
        cwd,
        model: settings.model,
        resume: resumeId,
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        systemPrompt: { type: "preset", preset: "claude_code", append },
        disallowedTools: ["WebSearch"],
        settingSources: ["user"],
        additionalDirectories: [brainDir],
        maxTurns: settings.maxTurns,
        env: childEnv,
        abortController: abort,
        stderr: (d) => process.stderr.write(d),
      },
    });
    for await (const m of q) {
      if (m.session_id) sessionId = lastSession = m.session_id;
      if (m.type === "assistant") {
        for (const b of m.message?.content || []) {
          if (b.type === "tool_use") {
            stepCount++;
            pending.push({ tool: b.name.replace(/^mcp__/, ""), text: summarize(b.name, b.input) });
          }
        }
      } else if (m.type === "result") result = m;
    }
    return { result, sessionId };
  };
  let lastSession = resume || null;

  let out = null;
  let error = null;
  try {
    out = await runAgent(job.prompt, resume);
  } catch (e) {
    if (resume && !abort.signal.aborted) {
      log("resume failed, starting fresh:", e.message);
      try {
        out = await runAgent(job.promptWithHistory || job.prompt, undefined);
      } catch (e2) {
        error = e2;
      }
    } else error = e;
  }
  clearInterval(beat);
  clearInterval(flusher);
  clearTimeout(deadline);
  if (!fenced) await flush();
  if (fenced) {
    fs.rmSync(runDir, { recursive: true, force: true });
    releaseThread(pidFile);
    log("stopped without saving: this run ended on the app's side");
    return;
  }

  const r = out?.result;
  let text = r?.result || "";
  let status = cancelled ? "cancelled" : error && !text ? "failed" : "done";
  if (r && r.subtype && r.subtype !== "success" && !text) text = `Stopped: ${r.subtype.replace(/_/g, " ")}.`;

  // files the agent left in ./outbox go to the Slack thread (and storage, by the app)
  const sent = [];
  const outbox = path.join(cwd, "outbox");
  // the card is not a file for the person: it is shown as Slack blocks
  const card = await readUi(outbox);
  if (card.issues) log("card not sent:", card.issues.slice(0, 5).join("; "));
  for (const f of fs.readdirSync(outbox).filter((x) => x !== UI_FILE).slice(0, 10)) {
    const fp = path.join(outbox, f);
    const st = fs.statSync(fp);
    if (!st.isFile() || st.size === 0) continue;
    if (st.size > MAX_FILE) {
      sent.push({ name: f, skipped: `too big (${Math.round(st.size / 1e6)} MB)` });
      continue;
    }
    try {
      await api("file", { name: f, data: fs.readFileSync(fp).toString("base64") });
      sent.push({ name: f, size: st.size });
    } catch (e) {
      sent.push({ name: f, skipped: e.message });
    }
  }

  // save the thread: session + work folder to storage
  const saved = { session: false, workspace: false, workspaceBytes: 0 };
  // a stopped run (cancel, time limit) threw before it returned: its session file is still on disk
  const sid = out?.sessionId || lastSession;
  try {
    if (sid && fs.existsSync(sessionFile(home, cwd, sid))) {
      await putStored("session", zlib.gzipSync(fs.readFileSync(sessionFile(home, cwd, sid))));
      saved.session = true;
    }
  } catch (e) {
    log("session save failed", e.message);
  }
  try {
    const b = tgz(cwd, ["./node_modules", "./.venv", "./outbox", "*/node_modules", "*/__pycache__"]);
    if (b.length <= MAX_TGZ) {
      await putStored("workspace", b);
      saved.workspace = true;
      saved.workspaceBytes = b.length;
    } else log("workspace too big to keep", b.length);
  } catch (e) {
    log("workspace save failed", e.message);
  }

  // brain patch: files this run added, changed or deleted
  const brainAfter = snapshot(brainDir);
  const brain = { put: {}, del: [], base: {} };
  let patchBytes = 0;
  for (const [p, h] of brainAfter) {
    if (brainBefore.get(p) === h) continue;
    const b = fs.readFileSync(path.join(brainDir, p));
    patchBytes += b.length;
    if (patchBytes > MAX_BRAIN_PATCH) break;
    brain.put[p] = b.toString("base64");
    if (brainBase.has(p)) brain.base[p] = brainBase.get(p);
  }
  for (const p of brainBefore.keys()) if (!brainAfter.has(p)) brain.del.push(p);

  await api("done", {
    status,
    text,
    error: error ? String(error.message || error) : r?.is_error ? r.subtype : null,
    steps: stepCount,
    turns: r?.num_turns || 0,
    files: sent,
    ui: card.ui || null,
    sessionId: saved.session ? sid : null,
    saved,
    workspaceFiles: listFiles(cwd),
    brain,
  });
  fs.rmSync(runDir, { recursive: true, force: true });
  releaseThread(pidFile);
  log("done", status, `${stepCount} steps`);
}

main()
  .catch(async (e) => {
    log("worker crashed", e?.stack || e);
    try {
      await api("done", { status: "failed", text: "", error: String(e?.message || e), steps: 0 });
    } catch {}
  })
  .finally(() => process.exit(0));
