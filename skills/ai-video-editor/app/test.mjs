// Offline tests: npm test. No key, no network, no money.
//   1. Pure checks: transcript format, playlists, the edit document, the chunk plan, the sandbox scripts, audio sync.
//   2. The app on an embedded Postgres (PGlite): projects, comments, the @agent queue, first-cut briefs,
//      the agent API (REST + MCP), save_edit / get_edit.
//   3. With ffmpeg on this machine: uploads, transcripts (a stand-in for Monid), the two scripts, and a whole render on
//      stand-ins for the sandboxes, which run the real bash files here.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as files from "@app/client/files";

for (const k of ["MONID_API_KEY", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "FILES_URL", "PUBLIC_URL"]) delete process.env[k];
const HOME = mkdtempSync(join(tmpdir(), "ave-test-"));
process.env.FILES_DIR = join(HOME, "files");

let fails = 0, n = 0;
const ok = (c, m) => { n++; if (!c) { fails++; console.log("FAIL", m); } else if (process.env.VERBOSE) console.log("ok  ", m); };
const throws = async (fn, re, m) => { try { await fn(); ok(false, `${m} (did not throw)`); } catch (e) { ok(re.test(e.message), `${m}: ${e.message}`); } };
const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

// the embedded Postgres (PGlite) starts first, so lib.mjs in this process reaches it too
const { PGlite } = await import("@electric-sql/pglite");
const { PGLiteSocketServer } = await import("@electric-sql/pglite-socket");
const pgPort = await freePort(), port = await freePort();
const pglite = await PGlite.create();
const pgServer = new PGLiteSocketServer({ db: pglite, port: pgPort, host: "127.0.0.1", maxConnections: 20 });
await pgServer.start();
const DATABASE_URL = `postgres://postgres@127.0.0.1:${pgPort}/postgres?sslmode=disable`;
process.env.DATABASE_URL = DATABASE_URL;

// ---------- 1. pure checks ----------
const { toWords, mergeSources } = await import("./words.mjs");
const { segmentsOf, isCloudRender, retireCuts, projectKeys, openVerified, withVerified, db: libDb } = await import("./lib.mjs");
const { mentionsAgent, briefText } = await import("./agent.mjs");
const { audioShort } = await import("./speech.mjs");
const { normalizeEdit, planChunks, playlistSeconds, chunkScript, prepScript, xcorrLag, CHUNK_S } = await import("./render.mjs");

const tr = toWords({ duration_seconds: 3, segments: [{ speaker: "SPEAKER_00", words: [{ word: "Hello", start: 0.1, end: 0.4 }, { word: "42" }, { word: "world", start: 1.0, end: 1.3 }] }] }, 3, { speaker: "Sam mic" });
ok(tr.speakers[0] === "Sam mic" && tr.words.length === 3 && tr.words[1][0] === 400 && tr.words[1][1] === 1000, "toWords: one speaker, a word with no time gets the gap");
const merged = mergeSources([{ label: "A", transcript: { words: [[500, 700, "two", 0, 500, 700]] } }, { label: "B", transcript: { words: [[100, 300, "one", 0, 100, 300]] } }]);
ok(merged.words.map((w) => w[2]).join(" ") === "one two" && merged.speakers.join() === "A,B" && merged.words[0][3] === 1, "mergeSources: time order, speaker = source");

ok(segmentsOf("#EXTM3U\n#EXTINF:6,\nseg_0000.m4s\n#EXTINF:6,\nseg_0001.m4s\n").join() === "init.mp4,seg_0000.m4s,seg_0001.m4s", "segmentsOf: flat playlist");
ok(segmentsOf('#EXTM3U\n#EXT-X-MAP:URI="chunks/aa/init.mp4"\n#EXTINF:6,\nchunks/aa/seg_000.m4s\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="chunks/bb/init.mp4"\n#EXTINF:6,\nchunks/bb/seg_000.m4s\n').length === 4, "segmentsOf: chunked playlist lists every init + segment");
ok(Math.abs(playlistSeconds("#EXTINF:6.000000,\na\n#EXTINF:5.5,\nb\n") - 11.5) < 1e-9, "playlistSeconds");
ok(mentionsAgent("@agent cut this") && mentionsAgent("please @Agent fix") && !mentionsAgent("mail me at x@agent.com") && !mentionsAgent("agent"), "mentionsAgent");
ok(/Goal: 30 s ad/.test(briefText({ goal: "30 s ad", format: "vertical", length: "30 s" })) && /1080x1920/.test(briefText({ goal: "x", format: "vertical" })), "briefText");

// two cameras with their own mics (a remote podcast), a screen recording and a 9:16 ad
const cam = (id, label, ms, extra = {}) => ({ id, label, key: `videos/t/sources/${id}-${label}.mp4`, size: 1000 + id, tx_status: "done", sync_offset_ms: 0,
  meta: { duration_ms: ms, has_audio: true, video: { width: 1920, height: 1080, fps: 30 } }, ...extra });
const SOURCES = [cam(1, "host", 600_000), cam(2, "guest", 500_000, { sync_offset_ms: -100_000 }),
  { id: 3, label: "screen", key: "videos/t/sources/3-screen.mp4", size: 3000, sync_offset_ms: -200_000, meta: { duration_ms: 120_000, has_audio: false, video: { width: 1730, height: 1080, fps: 30 } } },
  { id: 4, label: "ad", key: "videos/t/sources/4-ad.mp4", size: 4000, sync_offset_ms: 0, meta: { duration_ms: 29_000, has_audio: true, video: { width: 1080, height: 1920, fps: 30 } } }];
const EDIT = { audio: ["1", "2"], sources: { 4: { offset_ms: -400_000 } }, clips: [
  { in_ms: 10_000, out_ms: 50_000, video: "1" },                                       // guest has not joined yet: silence for that mic
  { in_ms: 150_000, out_ms: 170_000, video: "2", crop: { x: 0.5, y: 0.3, zoom: 1.5 } },
  { in_ms: 210_000, out_ms: 240_000, video: "3", fit: "contain" },
  { in_ms: 400_000, out_ms: 429_000, video: "4", fit: "contain", audio: "own", note: "ad" }] };
const edit = normalizeEdit(EDIT, SOURCES);
ok(edit.format.width === 1920 && edit.format.fps === 30 && edit.duration_ms === 119_000, `normalizeEdit: format + length (${edit.duration_ms})`);
ok(edit.sources["2"].offset_ms === -100_000 && edit.sources["4"].offset_ms === -400_000, "normalizeEdit: offsets default to sync, the edit's own win");
ok(edit.clips[1].crop.zoom === 1.5 && edit.clips[3].audio === "own" && edit.clips[2].fit === "contain", "normalizeEdit: keeps crop, fit, own audio");
ok(JSON.stringify(normalizeEdit(edit, SOURCES)) === JSON.stringify(edit), "normalizeEdit: a normalized edit stays the same");
{ const big = normalizeEdit({ ...EDIT, format: { width: 1e9, height: 99999, fps: 30 } }, SOURCES).format;
  ok(big.width === 4096 && big.height === 4096, "normalizeEdit: the frame is at most 4096 on a side"); }
await throws(() => normalizeEdit({ clips: [] }, SOURCES), /at least one/, "no clips");
await throws(() => normalizeEdit({ clips: [{ in_ms: 5, out_ms: 5, video: "1" }] }, SOURCES), /out_ms must be greater/, "empty clip");
await throws(() => normalizeEdit({ clips: [{ in_ms: 0, out_ms: 10, video: "99" }] }, SOURCES), /no ready source 99/, "unknown source");
await throws(() => normalizeEdit({ clips: [{ in_ms: 590_000, out_ms: 640_000, video: "1" }] }, SOURCES), /only 600000 ms long/, "clip past the end of its source");
await throws(() => normalizeEdit({ clips: [{ in_ms: 0, out_ms: 50_000, video: "2" }] }, SOURCES), /before source 2/, "clip before a late joiner starts");
await throws(() => normalizeEdit({ audio: ["3"], clips: [{ in_ms: 0, out_ms: 10, video: "1" }] }, SOURCES), /no audio/, "audio source with no sound");
await throws(() => normalizeEdit({ clips: [{ in_ms: 210_000, out_ms: 220_000, video: "3", audio: "own" }] }, SOURCES), /no sound of its own/, "own audio on a silent source");

const chunks = planChunks(edit, SOURCES);
const frames = chunks.reduce((t, c) => t + c.frames, 0);
ok(frames === 119 * 30 && chunks.length === 4 && chunks.slice(0, -1).every((c) => c.frames === CHUNK_S * 30), `planChunks: ${chunks.length} chunks, ${frames} frames`);
ok(new Set(chunks.map((c) => c.key)).size === chunks.length && /^[0-9a-f]{32}$/.test(chunks[0].key), "planChunks: one key per chunk");
ok(planChunks(edit, SOURCES).every((c, i) => c.key === chunks[i].key), "planChunks: same edit, same keys");
const moved = structuredClone(EDIT); moved.clips[3].in_ms += 1000; moved.clips[3].out_ms += 1000;
const chunks2 = planChunks(normalizeEdit(moved, SOURCES), SOURCES);
ok(chunks2[0].key === chunks[0].key && chunks2[1].key === chunks[1].key && chunks2[3].key !== chunks[3].key, "planChunks: a change at the end keeps the earlier chunks' keys");
ok(chunks[0].pieces[0].video_ms === 10_000 && chunks.at(-1).pieces.at(-1).own_audio === true, "planChunks: source time and own-audio pieces");

const script = chunkScript(chunks[0], edit, "t");
ok(!/https?:\/\/[^\s'"]*sources\//.test(script) && /-i "\$W"\/src\/[0-9a-f]{16}\.mp4/.test(script), "chunkScript: reads local files, never a storage URL");
ok(/aevalsrc=0\|0/.test(script), "chunkScript: silence for a mic that has not started");
ok(/nb_read_packets/.test(script) && /of 900 frames|of \d+ frames/.test(script), "chunkScript: checks every piece's frame count");
ok(script.includes(`"http://files.internal/videos/t/renders/chunks/${chunks[0].key}/$f"`) && /curl -sf --retry 4/.test(script) && /exit 5/.test(script), "chunkScript: every file goes to storage, with retries");
const adScript = chunkScript(chunks.at(-1), edit, "t");
ok(/force_original_aspect_ratio=decrease,pad=1920:1080/.test(adScript), "chunkScript: contain fit pads to the frame");
// own sound plays at its source's gain, and the gain is part of the chunk's key
const loud = structuredClone(EDIT); loud.sources[4] = { offset_ms: -400_000, gain_db: 6 };
const loudEdit = normalizeEdit(loud, SOURCES), chunksLoud = planChunks(loudEdit, SOURCES);
ok(chunksLoud.at(-1).key !== chunks.at(-1).key && chunksLoud.slice(0, -1).every((c, i) => c.key === chunks[i].key), "planChunks: gain on an own-audio clip changes that chunk's key only");
ok(/volume=6dB/.test(chunkScript(chunksLoud.at(-1), loudEdit, "t")) && /volume=0dB/.test(adScript) && !/volume=6dB/.test(adScript), "chunkScript: a clip's own sound plays at its source's gain");
const camOnly = normalizeEdit({ audio: [], sources: { 1: { gain_db: -3 } }, clips: [{ in_ms: 0, out_ms: 10_000, video: "1" }] }, SOURCES);
ok(/volume=-3dB/.test(chunkScript(planChunks(camOnly, SOURCES)[0], camOnly, "t")), "chunkScript: camera sound with no audio mix uses the camera's gain");

ok(audioShort(3500, 3600) && audioShort(57, 60) && !audioShort(3590, 3600) && !audioShort(59, 60) && !audioShort(null, 60) && !audioShort(60, null), "audioShort: more than 2 s or 0.5 % missing");
const fmp4 = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6.0,\nseg_0000.m4s\n#EXT-X-ENDLIST\n';
ok(!isCloudRender({ slug: "a", playlist: fmp4, hls_prefix: "videos/a/v1/hls/" }) && isCloudRender({ slug: "a", playlist: fmp4, hls_prefix: "videos/a/renders/" }) && !isCloudRender({ slug: "a", playlist: null, hls_prefix: "videos/a/renders/" }),
  "isCloudRender: an imported fMP4 video is not a cloud render");

// size-checked reads (what ffmpeg and ffprobe get in place of a storage link): a fake storage here stops two of
// three answers early, one with no error at all and one with a dropped connection
const blob = randomBytes(300_000); let upCalls = 0, upCut = 0, upMode = "flaky";
const up = http.createServer((req, res) => {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range), a = Number(m[1]), b = m[2] ? Math.min(Number(m[2]), blob.length - 1) : blob.length - 1;
  const full = blob.subarray(a, b + 1), head = { "Content-Range": `bytes ${a}-${b}/${blob.length}` };
  upCalls++;
  if (upMode === "dead" && a >= 100_000) { res.writeHead(206, head); return res.end(); }
  if (upMode === "good" || full.length < 2 || upCalls % 3 === 0) { res.writeHead(206, { ...head, "Content-Length": full.length }); return res.end(full); }
  upCut++;
  if (upCalls % 2) { res.writeHead(206, head); return res.end(full.subarray(0, Math.floor(full.length * 0.4))); }       // the body just ends
  res.writeHead(206, { ...head, "Content-Length": full.length }); res.write(full.subarray(0, Math.floor(full.length * 0.6))); setTimeout(() => res.destroy(), 5);
});
await new Promise((res) => up.listen(0, "127.0.0.1", res));
const read = (key, range) => fetch(`http://127.0.0.1:${up.address().port}/a.mp4`, { headers: { range } });
const bytes = async (url, range) => Buffer.from(await (await fetch(url, range ? { headers: { Range: range } } : {})).arrayBuffer());
const v = await openVerified("videos/t/sources/1-a.mp4", { size: blob.length, read, piece: 40_000 });
ok((await bytes(v.url)).equals(blob) && upCut >= 5 && !v.failed(), `openVerified: the whole object comes through byte for byte (${upCut} of ${upCalls} storage answers were cut short)`);
ok((await bytes(v.url, "bytes=123456-")).equals(blob.subarray(123456)) && (await bytes(v.url, "bytes=10-19")).equals(blob.subarray(10, 20)) && !v.failed(), "openVerified: byte ranges (ffmpeg seeks)");
ok((await fetch(v.url, { headers: { Range: `bytes=${blob.length}-` } })).status === 416, "openVerified: a range past the end is refused");
v.close();
ok((await withVerified("k", { read, piece: 40_000 }, async (url) => (await bytes(url)).length)) === blob.length, "withVerified: returns the reader's result");
await throws(() => openVerified("k", { size: blob.length - 1, read }), /bytes expected/, "openVerified: the stored size must equal the uploaded size");
upMode = "dead";
await throws(() => withVerified("videos/t/sources/1-a.mp4", { read, piece: 40_000 }, async (url) => { try { return (await bytes(url)).length; } catch { return -1; } }),
  /did not complete .*no bytes at 1\d{5}/, "withVerified: storage that stops for good makes the read fail, whatever the reader returned");
up.closeAllConnections(); up.close();

// the review page's upload: every part gets a signed link, part 1 included (the page code runs here with stubs)
const uploadSrc = readFileSync(new URL("./index.html", import.meta.url), "utf8").match(/async function uploadOne\(u\) \{[\s\S]*?\n\}\n/)?.[0];
ok(!!uploadSrc, "index.html has uploadOne");
{ // chapter and insert marks from a published version cannot put markup on the page
  const page = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const src = page.match(/function cleanMarks\(asset\) \{[\s\S]*?\n\}\n/)?.[0];
  const cleanMarks = new Function(`${src}; return cleanMarks;`)();
  const bad = '"><img src=x onerror=alert(1)>';
  const m = cleanMarks({ chapters: [[bad, 7], [12.5, "Intro"], "x"], inserts: [{ t0: bad, label: 5 }, null, { t0: "3", label: bad }] });
  ok(JSON.stringify(m.chapters) === JSON.stringify([[0, "7"], [12.5, "Intro"]]), "page: chapter times are numbers, names are text");
  ok(m.inserts.length === 2 && m.inserts[0].t0 === 0 && m.inserts[0].label === "5" && m.inserts[1].t0 === 3, "page: insert times are numbers, labels are text");
  ok(cleanMarks({}).chapters.length === 0 && cleanMarks({ chapters: "x", inserts: 4 }).inserts.length === 0, "page: marks that are not lists are dropped");
  ok(!/\$\{INSERTS\[ins\]\.label\}/.test(page) && (page.match(/\$\{esc\(INSERTS\[ins\]\.label\)\}/g) || []).length === 2, "page: insert labels are escaped where they are drawn");
}
for (const [parts, size] of [[23, 23 * 10 - 3], [1, 7]]) {
  const puts = []; let completed = 0;
  const rootStub = async (path, opts) => {
    if (path.endsWith("/sources")) return { id: 7, part_size: 10, parts };
    if (path.endsWith("/parts")) return { urls: Object.fromEntries(JSON.parse(opts.body).parts.map((n) => [n, `https://storage.test/part/${n}`])) };
    if (path.endsWith("/complete")) completed++;
    return { ok: true };
  };
  class XHR { constructor() { this.upload = {}; } open(m, url) { this.url = String(url); } send(blob) { puts.push([this.url, blob.size]); queueMicrotask(() => { this.status = 200; this.onload(); }); } }
  const uploadOne = new Function("root", "XMLHttpRequest", "BOOT", "uploads", "renderSources", "toast", "refreshSources", `${uploadSrc}; return uploadOne;`)(
    rootStub, XHR, { slug: "x" }, new Map(), () => {}, () => {}, async () => {});
  await uploadOne({ id: "tmp", label: "A", file: { name: "a.mp4", type: "video/mp4", size, slice: (a, b) => ({ size: b - a }) } });
  const urls = puts.map(([u]) => u).sort();
  ok(puts.length === parts && urls.join() === Array.from({ length: parts }, (_, i) => `https://storage.test/part/${i + 1}`).sort().join() && puts.reduce((t, [, b]) => t + b, 0) === size && completed === 1,
    `page upload, ${parts} part(s): every part PUT once to its signed link (${puts.length} PUTs, ${urls.filter((u) => !u.startsWith("https://")).length} without a link)`);
}

const prep = prepScript([{ key: SOURCES[0].key, size: 1001 }, { key: SOURCES[2].key, size: 3000 }]);
ok((prep.match(/^fetch /gm) || []).length === 2 && /xargs -P 8/.test(prep) && /download failed/.test(prep) && / 1001 "\$W"\/src\//.test(prep), "prepScript: whole files, parallel ranges, size check");

// audio sync: the same envelope 37 steps later is found
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) - 0.5;   // fixed noise, like speech loudness
const env = Float64Array.from({ length: 4000 }, rnd);
const late = new Float64Array(4000); late.set(env.subarray(0, 4000 - 37), 37);
const x = xcorrLag(env, late, 500);
ok(x.lag === 37 && x.score > 6, `xcorrLag: lag ${x.lag}, score ${x.score}`);

// ---------- stand-ins for Monid and for the sandboxes ----------
const speechRuns = [], boxes = { opened: [], closed: [], dirs: new Map() }, shared = new Map();
let speechFails = 0;
const body = async (req) => { const all = []; for await (const c of req) all.push(c); return Buffer.concat(all); };
const reply = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
const HAVE_FFMPEG = !spawnSync("ffmpeg", ["-version"]).error && !spawnSync("ffprobe", ["-version"]).error;
const fakes = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x"), at = `http://127.0.0.1:${fakes.address().port}`;
  if (u.pathname === "/v1/run") {
    const { provider, endpoint, input } = JSON.parse(await body(req)), done = (output, usd = 0) => reply(res, 200, { runId: "r1", status: "COMPLETED", output, cost: { value: usd }, providerResponse: { httpStatus: 200 } });
    if (provider === "sfs") return done(endpoint === "/put" ? { uploadUrl: `${at}/shared/${input.body.path}` } : endpoint === "/cat" ? { download_link: `${at}/shared/${input.body.path}` } : {});
    speechRuns.push({ provider, body: input.body });
    if (speechFails > 0) { speechFails--; return reply(res, 200, { runId: "r2", status: "FAILED", reason: "down", cost: { value: 0 }, providerResponse: { httpStatus: 400, error: "down" } }); }
    // the words are made from the length of the sound that was really sent
    const f = join(HOME, "heard.mp3"); writeFileSync(f, shared.get(JSON.stringify(input.body).match(/shared\/([^"?]+)/)[1]));
    const seconds = Number(spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]).stdout);
    const segments = Array.from({ length: Math.floor(seconds) }, (_, i) => ({ text: `w${i}`, start: i + 0.1, end: i + 0.5 }));
    if (provider !== "fishaudio") return reply(res, 500, { message: "only fishaudio is played here" });
    return done({ text: segments.map((x) => x.text).join(" "), duration: seconds, segments, speaker_turns: [] }, 0.006);
  }
  if (u.pathname.startsWith("/shared/")) { shared.set(u.pathname.slice(8), await body(req)); return res.end(); }
  if (u.pathname.startsWith("/files/")) {          // what a sandbox sees at http://files.internal/
    const path = join(process.env.FILES_DIR, u.pathname.slice(7));
    if (req.method === "PUT") { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, await body(req)); return res.end(); }
    if (!existsSync(path)) { res.writeHead(404); return res.end(); }
    const all = readFileSync(path), [, a, b] = /bytes=(\d+)-(\d+)/.exec(req.headers.range) || [, 0, all.length - 1];
    if (Number(b) >= all.length) { res.writeHead(416); return res.end(); }
    res.writeHead(206); return res.end(all.subarray(Number(a), Number(b) + 1));
  }
  const [, , name, action] = u.pathname.split("/"), dir = join(HOME, "boxes", name || "x");      // /box/<name>/<action>
  if (action === "open") { boxes.opened.push(name); mkdirSync(dir, { recursive: true }); return reply(res, 200, { fresh: true }); }
  if (action === "close") { boxes.closed.push(name); return reply(res, 200, {}); }
  if (boxes.lose && boxes.opened[0] === name) return reply(res, 410, { error: "gone" });
  if (action === "file") { const p = join(dir, u.searchParams.get("path").replace("/tmp/render/", "")); writeFileSync(p, await body(req)); return res.end(); }
  if (action === "exec") {
    const { command } = JSON.parse(await body(req)), env = { ...process.env, W: dir };
    for (const k of Object.keys(env)) if (/^(https?|all)_proxy$/i.test(k)) delete env[k];
    const p = spawn("bash", ["-c", command], { env, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = "";
    p.stdout.on("data", (d) => { stdout += d; }); p.stderr.on("data", (d) => { stderr += d; });
    p.on("exit", (exit) => setTimeout(() => reply(res, 200, { exit, stdout, stderr }), 20));
    return;
  }
  reply(res, 404, {});
});
await new Promise((r) => fakes.listen(0, "127.0.0.1", r));
const FAKE = `http://127.0.0.1:${fakes.address().port}`;
// the app asks https://api.monid.ai; here that is the stand-in, and nothing else outside this machine is reachable
const toFake = `const real = globalThis.fetch; globalThis.fetch = (u, o) => { u = String(u.url || u).replace("https://api.monid.ai", ${JSON.stringify(FAKE)}); if (!/^http:..(127.0.0.1|localhost)/.test(u)) throw new Error("no network in tests: " + u); return real(u, o); };`;
const FAKES = { MONID_API_KEY: "test", SANDBOX_URL: `${FAKE}/box`, SANDBOX_FILES_URL: `${FAKE}/files`, RENDER_POLL_MS: "200", NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(toFake)}` };

// ---------- 2. the app on an embedded Postgres ----------
const srv = spawn("node", ["server.mjs"], { env: { ...process.env, DATABASE_URL, PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`, ...FAKES }, stdio: ["ignore", "pipe", "pipe"] });
let log = ""; srv.stdout.on("data", (d) => { log += d; }); srv.stderr.on("data", (d) => { log += d; });
const B = `http://127.0.0.1:${port}`;
const j = async (p, o = {}) => { const r = await fetch(B + p, { ...o, headers: { "Content-Type": "application/json", ...(o.headers || {}) } }); const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { s: r.status, b }; };
try {
  for (let i = 0; i < 100; i++) { if ((await fetch(B + "/health").catch(() => null))?.ok) break; await new Promise((r) => setTimeout(r, 150)); }
  ok((await fetch(B + "/health")).ok, "server boots on an empty database (migrate)");
  ok((await (await fetch(B + "/")).text()).includes("AI Video Editor"), "home page");
  { // a path under the open prefixes that normalizes to a private route gets no route
    const raw = (path) => new Promise((res, rej) => http.request({ host: "127.0.0.1", port, path, method: "GET" }, (r) => { r.resume(); r.on("end", () => res(r.statusCode)); }).on("error", rej).end());
    const codes = [];
    for (const path of ["/public/../api/projects", "/agent/../api/projects", "/public/%2e%2e/api/projects", "/public/x/../../AGENTS.md", "/agent\\..\\api/projects", "//x/api/projects", "/public/../"])
      codes.push(await raw(path));
    ok(codes.every((c) => c === 404), `dot-dot paths under /public and /agent get 404 (${codes.join(" ")})`);
    ok((await raw("/api/projects")) === 200 && (await raw("/api/projects?x=/../y")) === 200, "a normal path and a query with dots still work");
  }
  const np = await j("/api/projects", { method: "POST", body: JSON.stringify({ title: "Test Podcast" }) });
  ok(np.b.slug === "test-podcast", "new project");
  const P = "/api/projects/test-podcast";
  const meta = (await j("/p/test-podcast/api/project")).b;
  ok(meta.has_edit === false && meta.render === null, "empty project: no edit, no render");
  ok((await fetch(B + "/p/test-podcast/hls/index.m3u8")).status === 404, "no playlist yet");

  // the agent token and the two prompts
  const prompt = await (await fetch(B + P + "/agent-prompt")).text();
  const tok = prompt.match(/ave_[\w-]+/)?.[0];
  ok(tok && prompt.includes(`${B}/agent/mcp`) && prompt.includes("save_edit") && prompt.includes("upload-sources.mjs") && prompt.includes("add-video.mjs"), "project prompt: token, MCP line, cloud edit, scripts");
  ok(!/graphed/i.test(prompt), "project prompt names no other service");
  const A = (tool, body = {}, t = tok) => j("/agent/" + tool, { method: "POST", body: JSON.stringify(body), headers: { Authorization: "Bearer " + t } });
  ok((await A("get_project", {}, "ave_wrongwrongwrongwrongwrongwrong")).s === 401 && (await j("/agent/tools")).s === 401, "agent API refuses a wrong or missing token");
  const tools = (await j("/agent/tools", { headers: { Authorization: "Bearer " + tok } })).b;
  ok(tools.project === "test-podcast" && ["save_edit", "render", "sync_sources", "add_source", "delete_source"].every((t) => tools.tools.some((x) => x.name === t)), `agent tools (${tools.tools.length})`);
  const guide = (await A("get_guide")).b;
  ok(typeof guide === "string" && guide.includes("7a. The cloud edit") && guide.includes(B) && !guide.includes("__SITE__"), "get_guide fills in the app's URL");
  const mcp = await j("/agent/mcp", { method: "POST", body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]), headers: { Authorization: "Bearer " + tok } });
  ok(mcp.b[0].result.serverInfo.name === "ai-video-editor" && mcp.b[1].result.tools.length === tools.tools.length, "MCP initialize + tools/list");

  // first-cut brief -> task -> progress -> done
  ok((await j(P + "/first-cut", { method: "POST", body: "{}" })).s === 400, "first cut: goal required");
  const fc = await j(P + "/first-cut", { method: "POST", body: JSON.stringify({ goal: "Tighten the episode", format: "landscape", length: "full length", by: "Sam" }) });
  ok(fc.b.task?.status === "queued", "first cut queued");
  ok((await j(P + "/first-cut", { method: "POST", body: JSON.stringify({ goal: "again" }) })).s === 400, "second request refused while queued");
  const lt = (await A("list_tasks")).b;
  ok(lt.length === 1 && lt[0].kind === "first_cut" && /Goal: Tighten the episode/.test(lt[0].request), "list_tasks shows the brief");
  ok((await A("claim_task", { task_id: lt[0].task_id })).b.status === "working" && (await A("claim_task", { task_id: lt[0].task_id })).s === 400, "claim once");
  await A("update_task", { task_id: lt[0].task_id, note: "Reading transcripts" });
  ok((await j(P + "/first-cut")).b.task.note === "Reading transcripts", "the page sees the progress note");

  // sources (rows straight into the database: no upload, no probe) and the edit document
  const pg = (await import("pg")).default;
  const db = new pg.Client({ connectionString: DATABASE_URL }); await db.connect();
  for (const s of SOURCES)
    await db.query(`insert into sources (project, label, file_name, size, key, status, tx_status, meta, sync_offset_ms, transcript, tx_words) values ($1,$2,$3,$4,$5,'ready',$6,$7,$8,$9,$10)`,
      ["test-podcast", s.label, `${s.label}.mp4`, s.size, s.key, s.meta.has_audio ? "done" : "skipped", JSON.stringify(s.meta), s.sync_offset_ms,
       s.id <= 2 ? JSON.stringify({ speakers: [s.label], words: [[12_000 + s.sync_offset_ms * -0 + (s.id === 2 ? 50_000 : 0), 12_400 + (s.id === 2 ? 50_000 : 0), s.label === "host" ? "hello" : "hi", 0, 0, 0]] }) : null, s.id <= 2 ? 1 : null]);
  const ge = (await A("get_edit")).b;
  ok(ge.sources.length === 4 && ge.draft === null && ge.sources[1].sync_offset_ms === -100_000 && ge.sources[2].has_audio === false, "get_edit lists sources with probe + sync");
  const bad = await A("save_edit", { edit: { clips: [{ in_ms: 590_000, out_ms: 640_000, video: "1" }] } });
  ok(bad.s === 400 && /only 600000 ms long/.test(bad.b.error), "save_edit refuses a clip past its source");
  const saved = await A("save_edit", { edit: EDIT });
  ok(saved.b.ok && saved.b.chunks === 4 && saved.b.duration_ms === 119_000, "save_edit: normalized, 4 chunks");
  ok((await A("get_edit")).b.draft.clips.length === 4, "the draft is kept");
  ok((await A("render_status")).s === 400, "no render yet");
  const txt = (await A("get_transcript", { sources: true })).b;
  ok(typeof txt === "string" && /host: hello/.test(txt), "get_transcript merges sources by label");

  // finish the first cut: the reply becomes a comment at 0:00
  const done = await A("complete_task", { task_id: lt[0].task_id, version: "v1", reply: "Kept the last take of the intro." });
  const cm = (await j("/p/test-podcast/api/comments")).b;
  ok(done.b.ok && cm.length === 1 && cm[0].t_ms === 0 && cm[0].resolved && cm[0].author === "Agent" && cm[0].task_status === "done", "first cut note at 0:00, resolved, linked to the task");

  // @agent comment -> task -> reply
  const c = await j("/p/test-podcast/api/comments", { method: "POST", body: JSON.stringify({ t_ms: 5000, t_end_ms: 9000, author: "Sam", body: "@agent tighten this" }) });
  ok(c.b.task_status === "queued", "@agent comment makes a task");
  ok((await j("/p/test-podcast/api/comments", { method: "POST", body: JSON.stringify({ t_ms: 1, author: "Sam", body: "plain note" }) })).b.task_status === undefined, "a plain comment does not");
  const q = (await A("list_tasks")).b;
  ok(q.length === 1 && q[0].kind === "comment" && q[0].at === "0:05–0:09", "comment task listed with its range");
  await A("claim_task", { task_id: q[0].task_id });
  ok((await A("complete_task", { task_id: q[0].task_id, reply: "Cut 0:06–0:08", version: "v2" })).b.reply_id > 0, "comment task completes with a reply");
  ok((await A("list_tasks", { status: "all" })).b.length === 2 && (await A("get_notes")).b.includes("Cut 0:06"), "task history + notes export");
  const fail = await j(P + "/first-cut", { method: "POST", body: JSON.stringify({ goal: "another" }) });
  ok((await j(P + "/first-cut", { method: "DELETE" })).b.task.status === "canceled" && fail.b.task.status === "queued", "cancel a queued first cut");

  // share link scope
  const sh = await j(P + "/share", { method: "POST", body: JSON.stringify({ on: true }) });
  ok(sh.b.share?.startsWith("/public/") && (await fetch(B + sh.b.share + "/")).ok, "share link on");
  ok((await j(sh.b.share + "/api/project")).b.share === null && (await fetch(B + "/public/not-a-real-token-xxxxxx/")).status === 404, "share view hides the admin; unknown token 404");
  await j(P + "/share", { method: "POST", body: JSON.stringify({ on: false }) });
  ok((await fetch(B + sh.b.share + "/")).status === 404, "share off -> 404");

  // another project's token cannot see this one
  await j("/api/projects", { method: "POST", body: JSON.stringify({ title: "Other" }) });
  const tok2 = (await (await fetch(B + "/api/projects/other/agent-prompt")).text()).match(/ave_[\w-]+/)[0];
  ok((await A("get_project", {}, tok2)).b.slug === "other" && (await A("get_edit", {}, tok2)).b.sources.length === 0, "a token sees only its project");
  ok((await A("delete_source", { source_id: 1 }, tok2)).s === 400, "a token cannot delete another project's source");

  // script cuts belong to the version they were made on; an imported video is not a cloud render
  const W20 = Array.from({ length: 20 }, (_, i) => [i * 400, i * 400 + 300, `w${i}`, 0, i * 400, i * 400 + 300]);
  await db.query(`update projects set playlist = $1, hls_prefix = 'videos/test-podcast/v1/hls/', transcript = $2, version = 'v1', updated_at = now() where slug = 'test-podcast'`,
    [fmp4, JSON.stringify({ speakers: ["A"], words: W20 })]);
  const m1 = (await j("/p/test-podcast/api/project")).b;
  ok(m1.has_edit === true && m1.rendered === false && m1.version === "v1", "an imported fMP4 version: rendered is false (Download MP4 stays on)");
  const cut = await j("/p/test-podcast/api/cuts", { method: "POST", body: JSON.stringify({ w0: 2, w1: 4, author: "Sam" }) });
  const count = async () => [(await j("/p/test-podcast/api/cuts")).b.length, (await j("/api/projects")).b.find((p) => p.slug === "test-podcast").cuts, (await A("get_notes", { format: "json" })).b.cuts.length].join();
  ok(cut.b.text === "w2 w3 w4" && (await count()) === "1,1,1", "a cut on v1 shows on v1 (page, list, notes)");
  await db.query(`update projects set version = 'v2', hls_prefix = 'videos/test-podcast/renders/', updated_at = now() + interval '1 second' where slug = 'test-podcast'`);
  const m2 = (await j("/p/test-podcast/api/project")).b;
  ok(m2.version === "v2" && m2.rendered === true && (await count()) === "0,0,0", "v2 starts with no cuts, and a renders/ version is a cloud render");
  ok(!/w2 w3 w4/.test((await A("get_notes")).b) && (await db.query(`select version from cuts where asset = 'test-podcast'`)).rows[0]?.version === "v1", "the v1 cut is kept in the table, out of the v2 notes");
  await retireCuts("test-podcast", "v1");
  ok(/^v1 \(replaced /.test((await db.query(`select version from cuts where asset = 'test-podcast'`)).rows[0].version), "retireCuts sets aside the cuts of a version that is published again");

  // deleting a project: the storage keys come from the database (versions, rendered chunks), then the rows go
  await db.query(`insert into chunk_cache (key, project, playlist, duration_ms) values ('abc123', 'test-podcast', $1, 6000)`, [fmp4]);
  await db.query(`insert into versions (project, version) values ('test-podcast', 'v1')`);
  const pk = await projectKeys({ slug: "test-podcast", version: "v2", hls_prefix: "videos/test-podcast/renders/", playlist: fmp4.replace("init.mp4", "chunks/zzz/init.mp4").replace("seg_0000", "chunks/zzz/seg_0000") });
  ok(["renders/chunks/abc123/init.mp4", "renders/chunks/abc123/seg_0000.m4s", "renders/chunks/abc123/index.m3u8", "renders/chunks/zzz/seg_0000.m4s", "renders/index.m3u8", "v1/meta.json", "v2/transcript.json", "meta.json"]
    .every((k) => pk.includes("videos/test-podcast/" + k)) && pk.every((k) => k.startsWith("videos/test-podcast/")), `projectKeys: versions, rendered chunks and project files (${pk.length} keys)`);
  await db.query(`delete from versions where project = 'test-podcast' and version = 'v1'`);

  // background work: only the newest process that started its workers takes it
  const lead = (await db.query(`select value from settings where key = 'lead'`)).rows[0]?.value;
  ok(/^[0-9a-f]{12}$/.test(lead || ""), "the app takes the lead on boot");
  const job = async (id) => (await db.query(`select status from jobs where id = $1`, [id])).rows[0].status;
  const until = async (fn, ms) => { for (const t0 = Date.now(); Date.now() - t0 < ms; ) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 300)); } return false; };
  await db.query(`update settings set value = 'a-newer-process' where key = 'lead'`);
  const { rows: [q1] } = await db.query(`insert into jobs (kind, project, ref) values ('noop', 'test-podcast', 'x') returning id`);
  await new Promise((r) => setTimeout(r, 5500));
  ok((await job(q1.id)) === "queued", "a process that lost the lead takes no new work");
  await db.query(`update settings set value = $1 where key = 'lead'`, [lead]);
  ok(await until(async () => (await job(q1.id)) === "done", 9000), "the lead process takes the queued work");

  // NO_WORKER=1 (smoke.mjs): a second copy of the app leaves the lead and work in progress alone
  const { rows: [w1] } = await db.query(`insert into jobs (kind, project, ref, status) values ('noop', 'test-podcast', 'y', 'working') returning id`);
  const { rows: [r1] } = await db.query(`insert into renders (project, version, edit, status, runner) values ('test-podcast', 'v9', '{}', 'rendering', $1) returning id`, [lead]);
  const port2 = await freePort();
  const srv2 = spawn("node", ["server.mjs"], { env: { ...process.env, DATABASE_URL, PORT: String(port2), NO_WORKER: "1" }, stdio: "ignore" });
  const up2 = await until(async () => (await fetch(`http://127.0.0.1:${port2}/health`).catch(() => null))?.ok, 15000);
  const { rows: [q2] } = await db.query(`insert into jobs (kind, project, ref) values ('noop', 'test-podcast', 'z') returning id`);
  ok(up2 && (await (await fetch(`http://127.0.0.1:${port2}/api/projects`)).json()).some((p) => p.slug === "test-podcast"), "a copy with NO_WORKER=1 serves the API");
  ok((await job(w1.id)) === "working" && (await db.query(`select status, runner from renders where id = $1`, [r1.id])).rows[0].status === "rendering"
    && (await db.query(`select value from settings where key = 'lead'`)).rows[0].value === lead, "that copy does not requeue work in progress or take the lead");
  ok(await until(async () => (await job(q2.id)) === "done", 9000), "new work still goes to the live process");
  srv2.kill();
  await db.query(`delete from renders where id = $1`, [r1.id]);
  const delOther = await j("/api/projects/other", { method: "DELETE" });
  ok(delOther.b.ok === true && !(await j("/api/projects")).b.some((p) => p.slug === "other"), "delete a project");

  // ---------- 3. uploads, transcripts and a render ----------
  if (!HAVE_FFMPEG) console.log("no ffmpeg here: uploads, transcripts and the render are not checked");
  else {
    const make = (name, args) => { const f = join(HOME, name), r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args, f]); if (r.status) throw new Error(String(r.stderr)); return f; };
    const camF = make("cam.mp4", ["-f", "lavfi", "-i", "testsrc=size=320x180:rate=30:duration=40", "-f", "lavfi", "-i", "sine=frequency=300:duration=40", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac"]);
    // a recording with pauses, so a long one can be cut in them
    const mic = make("mic.wav", ["-f", "lavfi", "-i", "aevalsrc='0.4*sin(2*PI*220*t)*lt(mod(t,7),6)':s=16000:d=40"]);
    const { slug } = (await j("/api/projects", { method: "POST", body: JSON.stringify({ title: "Render", language: "zh" }) })).b, Q = `/api/projects/${slug}`;
    const tokR = (await (await fetch(B + Q + "/agent-prompt")).text()).match(/ave_[\w-]+/)[0], R = (tool, b) => A(tool, b, tokR);

    // the page's way: parts to the app, a missing part is noticed, the list says what has arrived
    const data = readFileSync(camF);
    const src = (await j(Q + "/sources", { method: "POST", body: JSON.stringify({ file_name: "cam.mp4", size: data.length, content_type: "video/mp4", label: "Wide" }) })).b;
    ok(src.parts === 1 && src.part_size === files.PART, "upload starts");
    ok((await j(`/api/sources/${src.id}/complete`, { method: "POST" })).s === 500, "an upload with no parts cannot be finished");
    const { urls } = (await j(`/api/sources/${src.id}/parts`, { method: "POST", body: JSON.stringify({ parts: [1] }) })).b;
    ok((await fetch(B + urls[1], { method: "PUT", body: data.subarray(1) })).status === 409, "a part of the wrong size is refused");
    ok((await fetch(B + urls[1], { method: "PUT", body: data })).ok && (await j(`/api/sources/${src.id}/complete`, { method: "POST" })).b.bytes === data.length, "upload from the page");
    const part = await fetch(B + `/api/sources/${src.id}/file`, { headers: { range: "bytes=10-19" } });
    ok(part.status === 206 && Buffer.from(await part.arrayBuffer()).equals(data.subarray(10, 20)) && part.headers.get("content-type") === "video/mp4", "a source plays from the app, with byte ranges");

    // the script's way: signed links
    const script = (args, env = {}) => new Promise((done) => { const p = spawn("node", args, { env: { ...process.env, HOME, AVE_SITE: B, AVE_TOKEN: tokR, ...env } }); let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; }); p.on("close", (code) => done({ code, out })); });
    const got = await fetch(B + "/agent/scripts/upload-sources.mjs");
    ok(got.ok && (await got.text()).includes("upload-sources.mjs --site"), "the scripts can be fetched");
    const upl = await script(["scripts/upload-sources.mjs", `${mic}=Sam mic`]);
    ok(upl.code === 0 && /uploaded/.test(upl.out), `upload-sources.mjs ${upl.out.slice(-300)}`);
    const list = async () => (await j(Q + "/sources")).b;
    ok(await until(async () => (await list()).every((x) => x.tx_status === "done"), 40000), `both are transcribed ${JSON.stringify(await list())}`);
    const micS = (await list()).find((x) => x.label === "Sam mic"), words = (await j(`/api/sources/${micS.id}/transcript`)).b;
    ok(words.speakers[0] === "Sam mic" && words.words.length === micS.tx_words && Math.abs(micS.tx_words - 40) <= 2 && micS.tx_usd > 0, `the words, the speaker and the price are kept (${micS.tx_words}, $${micS.tx_usd})`);
    ok(speechRuns.length === 2 && speechRuns.every((r) => r.provider === "fishaudio"), "each recording is asked once, at the cheapest service");
    const link = (await R("get_source_url", { source_id: micS.id })).b;
    ok(Buffer.from(await (await fetch(link.url)).arrayBuffer()).equals(readFileSync(mic)) && (await fetch(link.audio_url)).ok, "signed links to a source and its sound");
    ok((await fetch(link.url.replace(/sig=.{4}/, "sig=AAAA"))).status === 403 && (await fetch(link.url.replace(`/file/${micS.id}`, `/file/${src.id}`))).status === 403 && (await fetch(link.url.replace(/exp=\d+/, "exp=1"))).status === 403, "a changed, moved or old link is refused");
    ok((await j("/api/spending")).b.usd > 0.01, "the spending is counted");

    // a render: two sandboxes, one lost at the start; its chunks go to another one
    const clips = [{ in_ms: 0, out_ms: 20_000, video: src.id, crop: { x: 0.5, y: 0.5, zoom: 1.2 } }, { in_ms: 21_000, out_ms: 40_000, video: src.id }];
    const sv = await R("save_edit", { edit: { format: { width: 320, height: 180, fps: 30 }, audio: [micS.id], clips } });
    ok(sv.b.chunks === 2, `save_edit ${JSON.stringify(sv.b).slice(0, 200)}`);
    boxes.lose = true;
    const rd = (await R("render", { changes: "first" })).b, status = async () => (await R("render_status")).b;
    ok((await j("/api/busy")).b.busy === true, "the app is busy while it renders");
    await until(async () => ["done", "failed"].includes((await status()).status), 90000);
    const st = await status();
    ok(st.status === "done" && st.chunks_done === 2 && st.stats.sandboxes === 2 && st.stats.usd > 0, `render ${JSON.stringify(st)}`);
    ok(boxes.opened.length === 2 && boxes.opened.every((b) => boxes.closed.includes(b)) && boxes.opened.every((b) => /^[a-z0-9-]{1,60}$/.test(b)), "every sandbox is stopped");
    const m3u8 = join(HOME, "out.m3u8"), pl = await (await fetch(B + `/p/${slug}/hls/index.m3u8`)).text();
    writeFileSync(m3u8, pl.replace(/(URI="|^)(chunks\/)/gm, `$1${B}/p/${slug}/hls/$2`));
    // not spawnSync: the app behind the link needs the database, which runs in this process
    const probe = JSON.parse(await new Promise((done) => { const c = spawn("ffprobe", ["-v", "error", "-protocol_whitelist", "file,http,tcp", "-allowed_extensions", "ALL", "-count_packets", "-show_entries", "stream=codec_type,nb_read_packets,width", "-of", "json", m3u8], { env: { ...process.env, http_proxy: "", HTTP_PROXY: "" } }); let out = ""; c.stdout.on("data", (d) => { out += d; }); c.on("close", () => done(out || "{}")); }));
    const vid = probe.streams?.find((x) => x.codec_type === "video");
    ok(Number(vid?.nb_read_packets) === 39 * 30 && vid.width === 320 && probe.streams.some((x) => x.codec_type === "audio"), `the player gets every frame of the edit (${JSON.stringify(vid)})`);
    ok(!readdirSync(join(HOME, "boxes", boxes.opened[1])).some((f) => f.startsWith("chunk.")), "a sandbox keeps no chunk files");
    clips[1].out_ms = 39_000; boxes.lose = false;
    await R("save_edit", { edit: { format: { width: 320, height: 180, fps: 30 }, audio: [micS.id], clips } }); await R("render", {});
    await until(async () => ["done", "failed"].includes((await status()).status), 60000);
    const st2 = await status();
    ok(st2.status === "done" && st2.version === "v2" && st2.chunks_cached === 1 && st2.chunks_done === 1, `a change renders only its chunk ${JSON.stringify(st2)}`);

    // a finished video from outside, with its transcript
    const add = await script(["scripts/add-video.mjs", camF, "--version", "v3", "--speakers", "Sam", "--changes", "outside"]);
    ok(add.code === 0 && /transcript done/.test(add.out), `add-video.mjs ${add.out.slice(-400)}`);
    const pv = (await j(`/p/${slug}/api/project`)).b;
    ok(pv.version === "v3" && pv.rendered === false && pv.words > 30 && (await fetch(B + `/p/${slug}/hls/init.mp4`)).ok, `the new version is up with its script (${pv.words} words)`);
    ok((await fetch(B + "/agent/version/v3/../../x", { method: "PUT", headers: { Authorization: "Bearer " + tokR }, body: "x" })).status >= 400
      && (await fetch(B + "/agent/version/v3/hls/evil.html", { method: "PUT", headers: { Authorization: "Bearer " + tokR }, body: "x" })).status === 400, "only a version's own files are taken");

    // a transcript that fails, and a second try
    speechFails = 9;
    await j(`/api/sources/${micS.id}/transcribe`, { method: "POST" });
    ok(await until(async () => (await list()).find((x) => x.id === micS.id).tx_status === "failed", 40000), "a transcript that no service can make fails with a reason");
    speechFails = 0;
    await j(`/api/sources/${micS.id}/transcribe`, { method: "POST" });
    ok(await until(async () => (await list()).find((x) => x.id === micS.id).tx_status === "done", 20000), "and works on the next try");

    ok((await j(Q, { method: "DELETE" })).b.ok, "delete the project");
    const left = []; (function walk(d) { for (const f of existsSync(d) ? readdirSync(d) : []) statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : left.push(f); })(join(process.env.FILES_DIR, "videos", slug));
    ok(left.length === 0, `no file of the project is left in storage (${left.join(", ")})`);

    // long recordings are cut in a pause
    const { cutPoints } = await import("./speech.mjs");
    const cuts = await cutPoints(mic, 40, 25);
    ok(cuts.length === 3 && cuts[0] === 0 && cuts[2] === 40 && cuts[1] % 7 > 6 && cuts[1] % 7 < 7, `cutPoints: in a pause (${cuts})`);
  }
  await db.end();
} catch (e) { ok(false, `${e.stack}\n--- server log ---\n${log.slice(-1500)}`); }
srv.kill(); fakes.closeAllConnections(); fakes.close();
await libDb.end().catch(() => {});
await pgServer.stop().catch(() => {});
await pglite.close().catch(() => {});
console.log(fails ? `${fails} of ${n} checks FAILED` : `all ${n} checks passed`);
rmSync(HOME, { recursive: true, force: true });
process.exit(fails ? 1 : 0);
