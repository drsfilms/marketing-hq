// Speech to words: takes the sound out of a stored video or recording and has it transcribed, word by word.
//
// The sound is sent as a small mono MP3. A long recording goes in parts of at most 50 minutes, cut in a pause, because
// the cheap services take an hour at most. Every part has backups (steps.transcribe in the shared client), and one
// Budget covers the whole recording. A job that is started again asks the same questions and does not pay twice.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Budget, runFirst } from "@app/client";
import { transcribe } from "@app/client/steps";
import * as files from "@app/client/files";
import { HOUR_USD, partName, spendingLimit, withVerified } from "./lib.mjs";

const PART_S = Number(process.env.SPEECH_PART_SECONDS || 3000);
const execFileP = promisify(execFile);
const ffmpeg = (args) => new Promise((ok, bad) => {
  const p = spawn("ffmpeg", ["-hide_banner", "-nostdin", ...args], { stdio: ["ignore", "ignore", "pipe"] }); let err = "";
  p.stderr.on("data", (d) => { err = (err + d).slice(-20_000); });
  p.on("error", bad);
  p.on("close", (c) => c === 0 ? ok(err) : bad(new Error(err.trim().split("\n").slice(-3).join(" ") || `ffmpeg exit ${c}`)));
});

// Seconds of sound in a file or behind a link: the first audio stream, or (unless trackOnly) the whole file when
// the stream has no length of its own. null = not known.
async function audioSeconds(input, { trackOnly = false } = {}) {
  for (let i = 0; i < 2; i++) {
    try {
      const raw = JSON.parse((await execFileP("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration:format=duration", "-of", "json", input],
        { maxBuffer: 4e6 })).stdout);
      const s = Number(raw.streams?.[0]?.duration), f = Number(raw.format?.duration);
      return s > 0 ? s : !trackOnly && f > 0 ? f : null;
    } catch { /* one more try */ }
  }
  return null;
}
// The audio made from a source is short when it misses more than 2 s (or 0.5 %) of the source's sound.
export const audioShort = (got, want) => got != null && want != null && got < want - Math.max(2, want * 0.005);

/** Where to cut a recording of `total` seconds: near every PART_S, in the middle of the longest pause around it. */
export async function cutPoints(file, total, part = PART_S) {
  const n = Math.ceil(total / part), out = [0];
  for (let i = 1; i < n; i++) {
    const t = (total / n) * i, from = Math.max(out.at(-1) + 1, t - 30);
    const log = await ffmpeg(["-loglevel", "info", "-ss", String(from), "-t", "60", "-i", file, "-af", "silencedetect=noise=-35dB:d=0.25", "-f", "null", "-"]);
    const pauses = [...log.matchAll(/silence_end: ([\d.]+) \| silence_duration: ([\d.]+)/g)].map((m) => ({ mid: Number(m[1]) - Number(m[2]) / 2, len: Number(m[2]) }));
    const best = pauses.sort((a, b) => b.len - a.len)[0];
    out.push(best ? from + best.mid : t);
  }
  return [...out, total];
}

/**
 * The words of a stored file → { words: [{ word, start, end, speaker }], seconds, usd }, or null when it has no sound.
 *
 * key       the stored video or recording; `size` its bytes when they are known.
 * audioKey  where the MP3 is kept (the audio sync reads it later).
 * job       names this piece of work: the same name asks the same questions again without paying twice.
 */
export async function speech({ key, size, audioKey, job, language, speakers = false }) {
  const dir = mkdtempSync(join(tmpdir(), "speech-")), mp3 = join(dir, "all.mp3");
  try {
    // mono 16 kHz 32k MP3: speech only, about 14 MB an hour. ffmpeg reads the source through a size-checked local link:
    // every byte it asks for comes whole from storage, or this throws and nothing is transcribed or paid for.
    let want = null;
    try {
      await withVerified(key, { size }, async (url) => {
        want = await audioSeconds(url, { trackOnly: true });
        await ffmpeg(["-loglevel", "error", "-y", "-i", url, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", mp3]);
      });
    } catch (e) {
      if (/does not contain any stream|matches no streams|Output file is empty/i.test(e.message)) return null;
      throw e;
    }
    // Second gate, when the source states its sound track's own length (MP4, MOV, WAV, ...; WebM and MKV state only
    // the file's length, which says nothing about the track): the audio must be as long as that track. Every byte
    // was read, so a short result means a damaged file. It is refused, not transcribed short.
    const got = await audioSeconds(mp3);
    if (audioShort(got, want)) throw new Error(`the audio came out ${got.toFixed(1)} s long, the source's sound track is ${want.toFixed(1)} s. The file may be damaged: export it again and upload it again.`);
    if (!(got > 0)) return null;
    const all = readFileSync(mp3);
    await files.put(audioKey, all, "audio/mpeg");

    const budget = new Budget(spendingLimit(HOUR_USD(language) * Math.max(got, 60) / 3600));
    // people are told apart within one answer only, so a conversation is sent in one piece
    const cuts = speakers || got <= PART_S * 1.1 ? [0, got] : await cutPoints(mp3, got);
    const words = [], left = [];      // left: files that are no longer needed once every part is done
    try {
      for (let i = 0; i + 1 < cuts.length; i++) {
        const from = cuts[i], seconds = cuts[i + 1] - from;
        let partKey = audioKey, data = all;
        if (cuts.length > 2) {
          const file = join(dir, `part${i}.mp3`);
          await ffmpeg(["-loglevel", "error", "-y", "-ss", from.toFixed(3), "-t", seconds.toFixed(3), "-i", mp3, "-ac", "1", "-ar", "16000", "-b:a", "32k", file]);
          data = readFileSync(file);
          partKey = partName(audioKey, i + 1);
          await files.put(partKey, data, "audio/mpeg");
          left.push(partKey);
        }
        // a part that is done is kept until all are, so trying a failed recording again pays only for the rest
        const saved = `${partKey}.json`, id = createHash("sha256").update(data).update(`${language || ""}|${speakers}`).digest("hex");
        const old = JSON.parse((await files.get(saved))?.toString("utf8") || "null");
        let found = old?.id === id ? old.words : null;
        if (!found) {
          const url = await files.share(partKey);
          ({ output: { words: found } } = await runFirst(transcribe({ url, seconds, language: language || undefined, speakers, fillers: true }), { key: `${job}|${i}`, budget }));
          await files.put(saved, Buffer.from(JSON.stringify({ id, words: found })), "application/json");
          await files.unshare(partKey).catch((e) => console.warn(`${partKey}: ${e.message}`));
        }
        left.push(saved);
        for (const w of found) words.push({ ...w, ...(w.start !== undefined && { start: w.start + from }), ...(w.end !== undefined && { end: w.end + from }) });
      }
    } catch (e) { throw Object.assign(e, { spent: budget.usd }); }
    for (const k of left) await files.remove(k).catch(() => {});
    return { words, seconds: got, usd: budget.usd };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
