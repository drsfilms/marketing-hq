// @ts-nocheck
// One video, script in → MP4 out:
//   1 spoken text   2 the voice reads it (voice.ts)   3 fit ≤29 s (pause trim + atempo ≤1.10)
//   4 the take (films.ts)   5-6 word check + fix (engine/fix_words.py) when a video model spoke the words
//   7 upscale (resize + grain, no AI)
// Every finished step stores its file key in videos.keys, so a restart resumes where it stopped, and paid calls have a
// key of their own (a replay returns the finished run for free). One Budget per clip: videos.usd is what was spent,
// videos.limit_usd what may be spent.
import { mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { one, pool, logVideo, setVideo } from "./db/sql";
import { Budget, runFirst } from "@app/client";
import { download } from "@app/client/files";
import { transcribe as hear } from "@app/client/steps";
import { film } from "@app/client/video";
import { budgets } from "./tools";
import { speak } from "./voice";
import { engineOf, filmRoutes, speaksOurs } from "./films";
import * as store from "./storage";
import { ENGINE, ffmpeg, run, duration, spoken, measure, TARGET, MAX_TEMPO, WORDS_PER_SEC } from "./media";
import { STEP_OF_STAGE } from "./eta";
import { makePoster } from "./links";
import { coreEnv, txToken } from "./config";

// More than this share of the script wrong after the fix = a failed take (status bad_take, not done).
export const BAD_TAKE = 0.2;

export const WORK = coreEnv().WORK_DIR || "/tmp/ugc-work";
export const TX = {
  get token() { return txToken(); },
  port: Number(coreEnv().PORT || 3000),
};

function spokenText(word) {
  const text = String(word || "");
  if (!text.trim()) return "";
  return text.startsWith(" ") ? text : ` ${text}`;
}

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// A word with no time still has to be heard. Place it in the gap between the
// timed words on either side so the alignment does not treat it as missing.
function placeMissingTimes(pieces) {
  const out = pieces.map((piece) => ({ ...piece }));
  let i = 0;
  while (i < out.length) {
    if (out[i].start != null && out[i].end != null) { i++; continue; }
    let run = i;
    while (run < out.length && (out[run].start == null || out[run].end == null)) run++;
    let prev = 0;
    for (let j = i - 1; j >= 0; j--) if (out[j].end != null) { prev = out[j].end; break; }
    let next = prev;
    for (let j = run; j < out.length; j++) if (out[j].start != null) { next = out[j].start; break; }
    const n = run - i;
    const span = Math.max(0, next - prev);
    for (let k = 0; k < n; k++) {
      const start = out[i + k].start ?? prev + (span * k) / n;
      let end = out[i + k].end ?? prev + (span * (k + 1)) / n;
      if (end < start) end = start;
      out[i + k].start = start;
      out[i + k].end = end;
    }
    i = run;
  }
  return out;
}

// Heard words → the shape the fixer reads: a leading space starts a new word. Every spoken word stays in the text,
// including one without a start or end time.
export function chunksFromWords(words) {
  const placed = placeMissingTimes(words.filter((w) => spokenText(w.word))
    .map((w) => ({ text: spokenText(w.word), start: finite(w.start), end: finite(w.end) })));
  return {
    text: placed.map((piece) => piece.text).join("").trim(),
    chunks: placed.map((piece) => ({ timestamp: [piece.start, piece.end], text: piece.text })),
  };
}

export async function transcribe(path, budget) {
  const seconds = await duration(path).catch(() => 0);
  if (!(seconds >= 0.1)) return { text: "", chunks: [] }; // a cut past the end of the take: nothing to hear
  const key = `tmp/tx/${randomUUID()}.wav`;
  await store.putFile(key, path);
  try {
    const { output } = await runFirst(hear({ url: await store.share(key), seconds, language: "en" }), { budget });
    return chunksFromWords(output.words);
  } finally {
    await store.unshare(key).catch((e) => console.warn(e.message));
    await store.del(key).catch((e) => console.warn(e.message));
  }
}

// ---------- the pipeline ----------
export async function renderVideo(v, options) {
  const budget = new Budget(v.limit_usd ?? 2);
  budget.usd = Number(v.usd) || 0;
  budgets().set(Number(v.id), budget); // the word check asks for transcripts over HTTP: they count too
  try {
    await pipeline(v, { ...options, budget });
  } finally {
    budgets().delete(Number(v.id));
    await pool.query("UPDATE videos SET usd = greatest(usd, $2) WHERE id = $1", [v.id, budget.usd]);
  }
}

async function pipeline(v, { heavy, holder = null, budget }) {
  const dir = join(WORK, `v${v.id}`);
  mkdirSync(dir, { recursive: true });
  // Cancel only flips the row. Stop before the next paid step, and stop if another worker took the clip.
  const alive = async () => {
    const row = await one("SELECT status, holder FROM videos WHERE id = $1", [v.id]);
    if (!row || row.status === "canceled" || (holder && row.holder !== holder)) {
      const err = new Error("canceled");
      err.canceled = err.fatal = true; // fatal: no backup is asked either
      throw err;
    }
  };
  const keys = { ...(v.keys || {}) };
  const save = async (k, local, fields = {}) => {
    keys[k] = `videos/${v.id}/${k}.${local.split(".").pop()}`;
    await store.putFile(keys[k], local);
    await setVideo(v.id, { keys, ...fields });
  };
  const local = async (k, name) => {
    const p = join(dir, name);
    if (!existsSync(p)) await store.getFile(keys[k], p);
    return p;
  };
  const log = (s) => logVideo(v.id, s);
  // Each stage records its step's start/end time (eta.ts learns the estimates from these).
  const steps = { ...(v.steps || {}) };
  let cur = null;
  const stage = (s) => {
    const now = Date.now(), step = STEP_OF_STAGE[s];
    if (cur && steps[cur] && !steps[cur].end) steps[cur].end = now;
    if (step) { steps[step] = { start: now }; cur = step; }
    return setVideo(v.id, { stage: s, steps });
  };
  const avatar = await one("SELECT * FROM avatars WHERE id = $1", [v.avatar_id]);
  if (!avatar) throw new Error("avatar not found");
  const engine = engineOf(v.engine);
  let model = v.model;
  const tag = (s) => `ugc-${v.created_at ? new Date(v.created_at).getTime() : 0}-v${v.id}-a${v.attempt}-${s}`;

  // 1 spoken text
  const sp = await spoken(v.script);
  const est = measure(sp.words);
  if (est.tooLong) throw new Error(`Too long: ~${est.read}s of speech. Cut about ${est.cut} words.`);
  writeFileSync(join(dir, "script-spoken.txt"), sp.spoken + "\n");

  // 2-3 voice MP3, fitted
  if (!keys.voice) {
    await alive();
    await stage("voice");
    const said = await speak(avatar.voice, sp.spoken, { key: tag("tts"), budget });
    const raw = join(dir, "voice-raw.audio");
    writeFileSync(raw, await download(said.url));
    await heavy(async () => {
      await ffmpeg(["-i", raw, "-af", "silenceremove=start_periods=1:start_threshold=-45dB:stop_periods=-1:stop_duration=0.3:" +
        "stop_threshold=-45dB:stop_silence=0.25", "-ar", "44100", join(dir, "voice-trim.wav")]);
      const trim = await duration(join(dir, "voice-trim.wav"));
      const tempo = Math.max(1, trim / TARGET);
      if (tempo > MAX_TEMPO) throw new Error(`The read is ${trim.toFixed(1)}s; fitting 29 s needs ${tempo.toFixed(3)}x. Cut about ${Math.ceil((trim - TARGET * MAX_TEMPO) * WORDS_PER_SEC)} words.`);
      await ffmpeg(["-i", join(dir, "voice-trim.wav"), "-af", `atempo=${tempo.toFixed(4)}`, "-c:a", "libmp3lame", "-b:a", "192k", join(dir, "voice.mp3")]);
      await log(`voice (${said.service}): ${(await duration(raw)).toFixed(2)}s → trim ${trim.toFixed(2)}s → atempo ${tempo.toFixed(3)} → ${(await duration(join(dir, "voice.mp3"))).toFixed(2)}s`);
    });
    await save("voice", join(dir, "voice.mp3"), { usd: budget.usd });
  }
  const voiceMp3 = await local("voice", "voice.mp3");
  const vsecs = await duration(voiceMp3);

  // 4 the take
  if (!keys.raw) {
    await alive();
    await stage("filming");
    const dialogue = v.brand ? sp.spoken.replace(new RegExp(`\\b${v.brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g"), () => v.brand.toUpperCase()) : sp.spoken;
    const routes = await filmRoutes(engine, { image: await store.share(avatar.image_key), audio: await store.share(keys.voice), length: vsecs, dialogue },
      { key: tag("film"), alive, log });
    await log(`filming ${vsecs.toFixed(1)}s, first ${routes[0].label}`);
    const shot = await film(routes, { key: tag("film"), budget });
    model = shot.model;
    writeFileSync(join(dir, "raw.mp4"), shot.data);
    await save("raw", join(dir, "raw.mp4"), { usd: budget.usd, model });
    await store.unshare(keys.voice).catch((e) => console.warn(e.message)); // the photo's link is shared with other clips
    await log(`take by ${model}: ${(await duration(join(dir, "raw.mp4"))).toFixed(2)}s, $${shot.usd.toFixed(3)}`);
  }

  // 5-6 check + fix
  if (!keys.fixed) {
    await alive();
    const raw = await local("raw", "raw.mp4");
    const fixed = join(dir, "fixed.mp4");
    let report = { splices: [], cuts: [], unfixed: [] };
    if (speaksOurs(model)) {
      await heavy(() => ffmpeg(["-i", raw, "-i", voiceMp3, "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", fixed]));
      await log("check: skipped (the photo speaks our recording, the words are the script)");
    } else {
      await stage("checking words");
      await heavy(async () => {
        const out = await run("python3", [join(ENGINE, "fix_words.py"), raw, voiceMp3, join(dir, "script-spoken.txt"), fixed, "--report", join(dir, "report.json")], {
          // serve.cjs binds every interface. Without that, this loopback call is refused:
          // the standalone server listens only on the container hostname.
          env: { UGC_TX_URL: `http://127.0.0.1:${TX.port}/internal/transcribe?video=${v.id}`, UGC_TX_TOKEN: TX.token }, timeoutMs: 40 * 60_000 });
        report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
        delete report.found;
        await log("check:\n" + out.split("\n").filter((l) => /splice|cut|wrong|extra|stutter/.test(l)).slice(0, 30).join("\n"));
      });
    }
    // Share of the script still wrong after the fix (unfixed spans can overlap, so cap at 100%).
    const total = sp.spoken.split(/\s+/).filter(Boolean).length || 1;
    const wrong = (report.unfixed || []).reduce((s, u) => s + (u.script ? u.script.split(/\s+/).filter(Boolean).length : 0), 0);
    report.wrong_pct = Math.min(1, wrong / total);
    if (report.wrong_pct > BAD_TAKE) await log(`take failed: ${Math.round(report.wrong_pct * 100)}% of the script is wrong after the fix`);
    await save("fixed", fixed, { report, usd: budget.usd });
  }

  // 7 upscale: Lanczos + light sharpen + phone grain, 1080x1920. A photo of another shape is cropped, not stretched
  if (!keys.final) {
    await alive();
    await stage("upscale");
    const fixed = await local("fixed", "fixed.mp4");
    const final = join(dir, "final.mp4");
    await heavy(() => ffmpeg(["-i", fixed, "-vf", "scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,setsar=1,unsharp=5:5:0.6:5:5:0,noise=alls=6:allf=t,format=yuv420p",
      "-c:v", "libx264", "-preset", "veryfast", "-threads", "2", "-b:v", "12M", "-maxrate", "14M", "-bufsize", "24M", "-tune", "grain",
      "-c:a", "copy", "-movflags", "+faststart", final], { timeoutMs: 30 * 60_000 }));
    await save("final", final, { secs: await duration(final) });
  }
  // Poster frame for the grids (a small JPEG, so the page never loads 65 videos to show 65 tiles). Never fatal.
  if (!keys.poster) {
    const f = join(dir, "final.mp4");
    const k = await makePoster(v.id, keys.final, heavy, existsSync(f) ? f : null).catch((e) => { log("poster: " + e.message); return null; });
    if (k) keys.poster = k;
  }

  if (cur && steps[cur] && !steps[cur].end) { steps[cur].end = Date.now(); await setVideo(v.id, { steps }); }
  rmSync(dir, { recursive: true, force: true });
}
