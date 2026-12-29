#!/usr/bin/env node
// Add a finished video to a project in the review app, as its first or next version. Runs on your machine (Node 22, ffmpeg).
// Create the project in the app first; its page has the token (Copy for agent).
//
//   node add-video.mjs <video.mp4> --site https://… --token ave_…      (or AVE_SITE / AVE_TOKEN)
//        [--version v2]               default v1; the same name again replaces that version
//        [--changes "..."]            what changed in this cut, shown in the version history
//        [--title "..."]              a new title for the project
//        [--speakers "Sam,Alex"]      names of the people, in the order they first speak
//        [--no-transcript]            comments only, no word script
//        [--transcript words.json]    a transcript you already have, no new run: {"segments":[{"speaker","words":[{"word","start","end"}]}]}
//        [--work <dir>]
//
// Steps (each one is skipped when its output already exists, so a re-run resumes):
//   1. ffmpeg -> fMP4 HLS, 6 s segments (video copied when it is H.264, else x264), and a mono 32k MP3 of the sound
//   2. PUT every file to the app, 6 at a time
//   3. publish_version. The app then transcribes the sound, which costs money: about $0.06 to $0.10 an hour, up to
//      $0.22 when a backup service has to do it.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, appendFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, basename } from "node:path";

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const has = (n) => args.includes(n);
const SITE = (flag("--site") || process.env.AVE_SITE || "").replace(/\/$/, ""), token = flag("--token") || process.env.AVE_TOKEN;
const src = args[0] && !args[0].startsWith("--") ? args[0] : undefined;   // the video file comes first
if (!src || !SITE || !token || !existsSync(src)) {
  console.error('usage: node add-video.mjs <video.mp4> --site <app url> --token <ave_…> [--version v2] [--changes "…"] [--speakers "A,B"] [--no-transcript | --transcript file.json]');
  process.exit(1);
}
const version = flag("--version") || "v1";
if (!/^\w[\w.-]{0,19}$/.test(version)) { console.error("version: like v1, v2"); process.exit(1); }
const call = async (path, init) => {
  for (let i = 1; ; i++) {
    const r = await fetch(`${SITE}/agent/${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(300_000) })
      .catch((e) => ({ ok: false, status: 0, json: async () => ({ error: e.cause?.code || e.message }) }));
    const out = await r.json().catch(() => ({}));
    if (r.ok) return out;
    if (i >= 6 || (r.status && r.status < 500 && r.status !== 429)) throw new Error(`${path}: ${r.status || ""} ${out.error || ""}`);
    await new Promise((ok) => setTimeout(ok, 2000 * i));
  }
};
const tool = (name, body = {}) => call(name, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const { slug } = await tool("get_project");      // a wrong token stops here, before any work
// the work folder belongs to this file: another cut under the same version name starts from the beginning
const st = statSync(src), id = createHash("sha1").update(`${SITE}|${resolve(src)}|${st.size}|${st.mtimeMs}`).digest("hex").slice(0, 8);
const work = resolve(flag("--work") || join(homedir(), ".cache", "video-review", `${slug}-${version}-${id}`));
const hlsDir = join(work, "hls");
mkdirSync(hlsDir, { recursive: true });

const run = (cmd, argv, { quiet } = {}) => new Promise((ok, bad) => {
  const p = spawn(cmd, argv, { stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  p.stdout.on("data", (d) => { out += d; if (!quiet) process.stdout.write(d); });
  p.stderr.on("data", (d) => { err += d; if (!quiet) process.stderr.write(d); });
  p.on("error", (e) => bad(e.code === "ENOENT" ? new Error(`${cmd} is not installed`) : e));
  p.on("close", (code) => code === 0 ? ok(out) : bad(new Error(`${cmd} ${argv.slice(0, 3).join(" ")} … exit ${code}\n${err.slice(-1500)}`)));
});
const step = (m) => console.log(`\n== ${m}`);

// ---------- 1. HLS ----------
const probe = JSON.parse(await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", src], { quiet: true }));
const vs = probe.streams.find((s) => s.codec_type === "video"), as = probe.streams.find((s) => s.codec_type === "audio");
const duration = Number(probe.format.duration);
if (!existsSync(join(hlsDir, "index.m3u8"))) {
  step(`HLS: ${vs?.codec_name} ${vs?.width}x${vs?.height}, ${as?.codec_name || "no audio"}, ${duration.toFixed(1)} s`);
  const v = vs?.codec_name === "h264" ? ["-c:v", "copy"] : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-force_key_frames", "expr:gte(t,n_forced*6)"];
  const a = as ? (as.codec_name === "aac" ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "160k"]) : ["-an"];
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-stats", "-y", "-i", src, "-map", "0:v:0", ...(as ? ["-map", "0:a:0"] : []), ...v, ...a,
    "-f", "hls", "-hls_time", "6", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4",
    "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", join(hlsDir, "seg_%04d.m4s"), join(hlsDir, "index.m3u8.tmp")]);
  // write the playlist last so a killed run re-encodes instead of uploading half a stream
  writeFileSync(join(hlsDir, "index.m3u8"), readFileSync(join(hlsDir, "index.m3u8.tmp")));
}
const ownTranscript = flag("--transcript"), listen = as && !ownTranscript && !has("--no-transcript"), mp3 = join(work, "audio.mp3");
if (listen && !existsSync(mp3)) {
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", "-f", "mp3", `${mp3}.tmp`]);
  renameSync(`${mp3}.tmp`, mp3);
}
const files = readdirSync(hlsDir).filter((f) => f === "init.mp4" || f.endsWith(".m4s") || f === "index.m3u8").sort();
const size = files.filter((f) => f !== "index.m3u8").reduce((a, f) => a + statSync(join(hlsDir, f)).size, 0);

// ---------- 2. upload ----------
const doneLog = join(work, "uploaded.txt");
const done = new Set(existsSync(doneLog) ? readFileSync(doneLog, "utf8").split("\n").filter(Boolean) : []);
const todo = files.filter((f) => !done.has(f));
step(`upload ${todo.length} of ${files.length} files (${(size / 1e9).toFixed(2)} GB)`);
const put = async (name, data) => {
  if (data.length > 90e6) throw new Error(`${name} is ${Math.round(data.length / 1e6)} MB and one file may have 90 MB. Export the video at a lower bitrate (or as something other than H.264, then this script encodes it).`);
  await call(`version/${version}/${name}`, { method: "PUT", body: data });
};
let n = 0;
async function upload(f) {
  await put(`hls/${f}`, readFileSync(join(hlsDir, f)));
  appendFileSync(doneLog, f + "\n");
  if (++n % 20 === 0 || n === todo.length) console.log(`  ${n}/${todo.length}`);
}
const queue = [...todo];
await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) await upload(queue.shift()); }));

// ---------- 3. publish ----------
step("publish");
const names = (flag("--speakers") || "").split(",").map((x) => x.trim()).filter(Boolean);
await put("meta.json", Buffer.from(JSON.stringify({ duration, size, file: basename(src).replace(/\.[^.]+$/, "") + ".mp4" })));
// always sent: a version published again must not keep the old words
await put("transcript.json", Buffer.from(ownTranscript ? readFileSync(ownTranscript) : "null"));
if (listen) await put("audio.mp3", readFileSync(mp3));
const out = await tool("publish_version", { version, changes: flag("--changes"), title: flag("--title"), speakers: names, ...(listen && { transcribe: true }) });
console.log(`published ${version}: ${out.review_url} (private; turn on a share link from the project list)`);
console.log(`Work files (safe to delete): ${work}`);
if (listen) {
  process.stdout.write("transcribing (you may stop waiting, the app goes on)");
  for (;;) {
    await new Promise((ok) => setTimeout(ok, 10_000));
    const t = (await tool("get_project")).transcript;
    if (!["queued", "working"].includes(t?.status)) { console.log(t?.status === "failed" ? `\ntranscript failed: ${t.error}` : "\ntranscript done"); process.exitCode = t?.status === "failed" ? 1 : 0; break; }
    process.stdout.write(".");
  }
}
