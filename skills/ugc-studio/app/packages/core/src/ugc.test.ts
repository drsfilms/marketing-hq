// @ts-nocheck
// Offline test: fake Monid, Venice and AI Gateway behind fetch, embedded Postgres, local files, real ffmpeg + python
// fixer. `npm test` (needs ffmpeg + python3; spends nothing)
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";

const T = mkdtempSync(join(tmpdir(), "ugc-test-"));
process.env.PGLITE_DIR = "memory";
process.env.FILES_DIR = join(T, "storage");
process.env.WORK_DIR = join(T, "work");
process.env.CLOUDFLARE_ACCOUNT_ID = "acc";
for (const k of ["DATABASE_URL", "FILES_URL", "MONID_API_KEY", "VENICE_API_KEY", "CLOUDFLARE_API_TOKEN"]) delete process.env[k];

const { forgetHealth, timing } = await import("@app/client");
const { forgetQuotes } = await import("@app/client/video");
timing.second = 0;
const warned = [];
console.warn = (...a) => warned.push(a.join(" ")); // the failures below are made on purpose
const { q, one, pool, retryVideo } = await import("./db/sql");
const { migrate } = await import("./db/migrate");
const { seed, busy, processProject, heavy, releaseFinishedHolders } = await import("./worker");
const { plan, createVideos } = await import("./plan");
const { renderVideo, TX, chunksFromWords, BAD_TAKE } = await import("./render");
const { ffmpeg, duration, spoken } = await import("./media");
const { clean, scriptsFrom } = await import("./writer");
const { spendingLimit } = await import("./tools");
const { handleApi, fileResponse, mediaResponse } = await import("./api");
const store = await import("./storage");

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
const stored = (key) => join(process.env.FILES_DIR, key);
const probe = (file, entries, stream = "v:0") => execFileSync("ffprobe", ["-v", "error", "-select_streams", stream, "-show_entries", `stream=${entries}`, "-of", "csv=p=0", file]).toString().trim();
ok(TX.token && TX.token === process.env.UGC_TX_TOKEN, "the word-check token is one process value");
{
  const heard = chunksFromWords([{ word: "And", start: 0.1, end: 0.4 }, { word: "so", start: 0.5, end: 0.7 }]);
  ok(heard.chunks[0].text === " And" && heard.chunks[0].timestamp[0] === 0.1 && heard.chunks[1].text === " so", "transcription words become timed chunks");
  ok(heard.text === "And so", `transcription text joins the words (${heard.text})`);
  const gap = chunksFromWords([{ word: "And", start: 0.1, end: 0.4 }, { word: "so" }, { word: "my", start: 0.8, end: 1.0 }]);
  ok(gap.text === "And so my" && gap.chunks.length === 3, `an untimed word stays in the transcript (${gap.text})`);
  ok(gap.chunks[1].timestamp[0] >= 0.4 && gap.chunks[1].timestamp[1] <= 0.8, `an untimed word sits between its neighbors (${gap.chunks[1].timestamp})`);
}

const { pgliteDir } = await import("./db/pglite");
ok(pgliteDir("memory") === "memory", "an explicit database dir is kept");
{
  const back = process.cwd();
  process.chdir(join(back, "packages", "dashboard"));
  const rooted = pgliteDir(undefined);
  process.chdir(back);
  ok(rooted === join(back, ".data", "pglite"), "the default database stays at the app root");
}

// ---------- the fake services ----------
await ffmpeg(["-f", "lavfi", "-i", "sine=f=200:d=6", "-c:a", "libmp3lame", join(T, "tts.mp3")]);
await ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=480x854:r=24:d=6", "-f", "lavfi", "-i", "sine=f=300:d=6", "-c:v", "libx264", "-preset", "ultrafast",
  "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", join(T, "take.mp4")]);
await ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=640x640:r=24:d=6", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", join(T, "square.mp4")]);

const SCRIPT = "My front desk missed a third of our calls. Then I found Acme. Now every call gets answered. If your phones ring off the hook, click the link.";
const THREAD = "https://www.reddit.com/r/smallbusiness/comments/p1/x/";
const calls = []; // { id, body, maxCost } of every paid or free service call, in order
const asked = (re, from = 0) => calls.slice(from).filter((c) => re.test(c.id));
const down = new Set(); // ids that answer 503
let gone = new Set(); // voice ids the services have forgotten
let clones = 0, siteText = "", hears = () => [], take = "take.mp4";
const NOT_FOUND = { status: 404, body: { error: "voice not found" } };
const film = () => ({ video_url: `https://media.test/${take}` });
const PRICE = { "fishaudio /text-to-speech": 0.002, "heygen /text-to-speech": 0.002, "heygen /v1/video/heygen-avatar-6-i2v": 0.3, "bytedance /v1/video/seedance-2.5": 0.6, "alibaba /v1/video/wan2.7-i2v": 0.6, "fishaudio /speech-to-text": 0.0001 };
const monid = {
  "sfs /put": ({ path }) => ({ uploadUrl: `https://up.test/${path}` }),
  "sfs /cat": ({ path }) => ({ url: `https://shared.test/${path}` }),
  "sfs /rm": () => ({}),
  "fishaudio /voices/clone": () => ({ voice_id: `fish-${++clones}` }),
  "heygen /voices/clone": () => ({ voice_id: `heygen-${++clones}` }),
  "fishaudio /text-to-speech": ({ voice_id }) => (gone.has(voice_id) ? NOT_FOUND : { audio: { download_link: "https://media.test/tts.mp3" } }),
  "heygen /text-to-speech": ({ voice_id }) => (gone.has(voice_id) ? NOT_FOUND : { audio_url: "https://media.test/tts.mp3" }),
  "heygen /v1/video/heygen-avatar-6-i2v": film, "alibaba /v1/video/wan2.7-i2v": film, "bytedance /v1/video/seedance-2.5": film,
  "fishaudio /speech-to-text": () => ({ segments: hears() }),
  "sft /free/reddit/search": () => ({ posts: [{ id: "p1", title: "front desk missing calls every day", selftext: "we miss calls", url: THREAD, score: 5 }] }),
  "sft /free/reddit/comments": () => ({ comments: [{ author: "a", score: 3, body: "we lose patients when nobody picks up" }, { author: "AutoModerator", score: 9, body: "I am a bot" }] }),
  "context.dev /web/scrape/markdown": () => ({ markdown: siteText }),
};
let venice = "ok"; // ok | broke (no credits) | off (the price list is out of reach)
const llm = (m) => {
  if (m.includes("plan Reddit research")) return { brand: "Acme", what: "AI receptionist", buyers: "clinic owners", jobs: ["answers calls"],
    proof: ["answers 100 percent of calls"], cta: "Book a demo", queries: ["front desk missing calls", "how do you handle missed calls"] };
  if (m.includes("voice-of-customer")) return { pains: [{ pain: "missed calls", summary: "they miss calls", quote: "we lose patients when nobody picks up",
    url: THREAD, threads: 1 }, { pain: "fake", summary: "x", quote: "never said this", url: "https://www.reddit.com/r/fake" }],
    outcomes: [{ outcome: "every call answered", detail: "x", url: "" }], angles: [{ headline: "No more missed calls", pain: "missed calls" }], language: ["nobody picks up"], gaps: "" };
  if (m.includes("write scripts for vertical UGC")) return { scripts: [
    { style: "story", angle: "missed calls", pain: "missed calls", persona: "clinic owner", script: SCRIPT + " “quoted” — dash", claims: ["a third"] },
    { style: "hook", angle: "illegal", pain: "missed calls", persona: "owner", script: "this feels illegal to know. Acme answers every call. Click the link.", claims: [] }] };
  throw new Error("unexpected prompt");
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  if (u.hostname === "127.0.0.1") return realFetch(url, init);
  if (u.hostname === "media.test") return new Response(readFileSync(join(T, u.pathname)));
  if (u.hostname === "up.test") return new Response("");
  const b = JSON.parse(init.body || "{}");
  if (u.hostname === "api.venice.ai") {
    if (u.pathname.endsWith("/quote")) return venice === "off" ? new Response("", { status: 500 }) : Response.json({ quote: parseInt(b.duration) * (b.model.startsWith("muse") ? 0.05 : 0.13) });
    if (u.pathname.endsWith("/retrieve")) return new Response(readFileSync(join(T, take)), { headers: { "content-type": "video/mp4" } });
    calls.push({ id: `venice ${b.model}`, body: b });
    return venice === "broke" ? Response.json({ error: "Insufficient balance" }, { status: 402 }) : Response.json({ model: b.model, queue_id: "q" });
  }
  if (u.hostname === "api.monid.ai") {
    const id = `${b.provider} ${b.endpoint}`, input = b.input?.body || b.input?.queryParams || {};
    calls.push({ id, body: input, maxCost: b.maxCost });
    let out = down.has(id) || !monid[id] ? { status: 503, body: { message: "down" } } : monid[id](input);
    if (!out.status) out = { status: 200, body: out };
    return Response.json({ runId: `r${calls.length}`, status: "COMPLETED", output: out.body, providerResponse: { httpStatus: out.status }, cost: { value: out.status === 200 ? Math.min(PRICE[id] || 0, b.maxCost) : 0 } });
  }
  if (u.pathname.includes("/ai/v1/chat/completions")) {
    calls.push({ id: `llm ${b.model}`, body: b });
    return Response.json({ choices: [{ message: { content: "```json\n" + JSON.stringify(llm(b.messages.at(-1).content)) + "\n```" }, finish_reason: "stop" }], usage: { prompt_tokens: 4000, completion_tokens: 800 } });
  }
  throw new Error(`unexpected request ${u}`);
};

// ---------- boot ----------
await migrate();
// an avatar seeded before the v2 photos (old image key) must get the new photo in place, not a duplicate
await pool.query("INSERT INTO avatars (name, persona, image_key) VALUES ('Maria · Car', 'old', 'avatars/seed-01-latina-wavy--car.jpg')");
const seeding = seed();
ok(await busy(), "seeding counts as work, so the container stays awake");
await seeding;
ok(!(await busy()), "nothing to do: not busy");
const thumbs = await q("SELECT thumb_key FROM avatars WHERE NOT archived");
ok(thumbs.every((a) => a.thumb_key && existsSync(stored(a.thumb_key))), `avatar thumbs made (${thumbs.filter((a) => a.thumb_key).length}/${thumbs.length})`);
ok((await one("SELECT count(*)::int n FROM boards")).n === 1, "first board created on seed");
const upd = await one("SELECT count(*)::int n, max(image_key) k FROM avatars WHERE name = 'Maria · Car'");
ok(upd.n === 1 && upd.k === "avatars/seed-01-latina-wavy--car-v2.jpg", `v2 photo swapped in place (${upd.n} row, ${upd.k})`);
ok((await one("SELECT count(*)::int n FROM avatars")).n === 65, "65 built-in avatars");
await seed();
ok((await one("SELECT count(*)::int n FROM avatars")).n === 65, "seed is idempotent");
ok(existsSync(stored((await one("SELECT ref_key FROM voices WHERE id = 'default'")).ref_key)) && !calls.length, "the voice sample is stored; booting calls no service");

// cleaning + spoken
ok(clean('He said "hi" — it’s 24/7: 95% at 9:45 p.m.') === "He said hi, it's 24/7 95 percent at 9:45 p.m.", "clean keeps 24/7 and 9:45");
ok((await spoken("It's 24/7 at 2am")).spoken.includes("twenty-four seven"), "spoken spells numbers");
ok(scriptsFrom('{"scripts": [{"script": "One.", "claims": ["x"]}, {"script": "Two.", "claims": ["y"').length === 1 && !scriptsFrom("sorry, no").length, "a reply that was cut off keeps its complete scripts");

// ---------- research → scripts ----------
const p = await one("INSERT INTO projects (url, n) VALUES ('https://acme.test', 2) RETURNING *");
let page = `<title>Acme</title><h1>AI receptionist</h1>${"<p>Answers every call, day and night, number </p>".repeat(1)}${Array.from({ length: 12 }, (_, i) => `<p>Answers every call for clinic number ${i}, day and night.</p>`).join("")}`;
const fakeSite = http.createServer((req, res) => res.end(page)).listen(0);
const siteUrl = `http://127.0.0.1:${fakeSite.address().port}`;
await pool.query("UPDATE projects SET url = $1 WHERE id = $2", [siteUrl, p.id]);
await processProject(await one("SELECT * FROM projects WHERE id = $1", [p.id]));
const pr = await one("SELECT * FROM projects WHERE id = $1", [p.id]);
ok(pr.status === "done", `project done (${pr.status} ${pr.error || ""})`);
ok(pr.insights.pains.length === 2 && pr.insights.pains[1].url === "" && pr.insights.pains[1].quote === "" && pr.insights.pains[0].quote, "made-up quote + link dropped");
ok(pr.usd > 0.02 && pr.usd < 0.25 && pr.threads === 1, `research spending recorded in dollars ($${pr.usd.toFixed(3)}, ${pr.threads} thread)`);
{
  const corpus = readFileSync(stored(`projects/${p.id}/corpus.md`), "utf8");
  ok(corpus.includes("nobody picks up") && !corpus.includes("I am a bot") && corpus.includes("r/smallbusiness"), "the corpus has the comments, without bots");
  ok([...new Set(asked(/^llm/).map((c) => c.id))].join() === "llm anthropic/claude-sonnet-5.6,llm openai/gpt-6.2-sol" && asked(/^llm/).every((c) => !("temperature" in c.body)), "Claude reads the page, GPT writes the scripts, no temperature");
}
const scripts = await q("SELECT * FROM scripts WHERE project_id = $1 ORDER BY id", [p.id]);
ok(scripts.length === 2 && !scripts[0].text.includes("“") && !scripts[0].text.includes("—"), "2 scripts written and cleaned");
{ // a page that only works with JavaScript is read by a service; Reddit down stops the job before it writes
  page = "<title>Acme</title>";
  const { readSite, reddit } = await import("./research");
  const n = calls.length;
  siteText = "Acme answers calls. ".repeat(40);
  for (const id of Object.keys(monid)) if (/scrape/.test(id)) down.delete(id);
  const seen = await readSite(siteUrl).catch((e) => e.message);
  ok(calls.length > n && seen.length > 0, `an empty page is asked for again elsewhere (${asked(/./, n).map((c) => c.id).join(", ")})`);
  monid["sft /free/reddit/search"] = () => ({ status: 503, body: {} });
  const err = await reddit(["front desk missing calls"]).catch((e) => e.message);
  ok(/could not be searched/.test(err) && asked(/scrapecreators \/reddit\/search/, n).length === 1, "Reddit search asks its backup, then says that it failed");
  forgetHealth();
}

// ---------- estimates ----------
const est = await plan({ items: scripts.map((s) => ({ script_id: s.id })), avatar_ids: [1] });
ok(est.engine === "scene" && est.rows.length === 2 && est.usd > 0.4 && est.usd < 1.2, `estimate $${est.usd.toFixed(2)}`);
ok(Math.abs(est.max_usd - est.rows.reduce((s, r) => s + spendingLimit(r.usd), 0)) < 1e-9 && est.max_usd > est.usd, `and its limit $${est.max_usd.toFixed(2)}`);
const long = await plan({ items: [{ text: Array(140).fill("word").join(" ") }], avatar_ids: [1] });
ok(long.rows[0].tooLong && long.usd === 0, "too-long script flagged");
const all = await plan({ items: scripts.map((s) => ({ script_id: s.id })), avatar_ids: [1, 1], pair: "all", engine: "avatar" });
ok(all.rows.length === 4 && all.engine === "avatar", "pair=all multiplies");
{
  venice = "off"; forgetQuotes();
  const e = await plan({ items: [{ script_id: scripts[0].id }], avatar_ids: [1] });
  ok(e.usd > 0.2 && e.usd < 1, `no price from Venice: estimated at HeyGen's price ($${e.usd.toFixed(2)})`);
  venice = "ok"; forgetQuotes();
}

// pasted scripts are saved once and linked to their videos
const before0 = (await one("SELECT count(*)::int n FROM scripts")).n;
const pv = await createVideos({ items: [{ text: "Pasted script here. Click the link." }, { text: "Pasted script here. Click the link." }], avatar_ids: [1], engine: "avatar" });
const after0 = (await one("SELECT count(*)::int n FROM scripts")).n;
ok(after0 === before0 + 1 && (await one("SELECT count(*)::int n FROM videos WHERE id = ANY($1) AND script_id IS NOT NULL", [pv.ids])).n === 2, "pasted script saved once, both videos linked");
ok(await busy(), "queued clips count as work");
await pool.query("DELETE FROM videos WHERE id = ANY($1)", [pv.ids]);

const row = (id) => one("SELECT * FROM videos WHERE id = $1", [id]);
const make = async (engine, item = { script_id: scripts[0].id }) => (await createVideos({ items: [item], avatar_ids: [1], engine })).ids[0];
const render = async (id, o = {}) => { await renderVideo(await row(id), { heavy, ...o }); return row(id); };

// ---------- the avatar engine (no fixer) ----------
let n0 = calls.length;
let v = await render(await make("avatar"));
ok(v.keys.voice && v.keys.raw && v.keys.fixed && v.keys.final && v.model === "heygen-avatar-6-turbo", `avatar: all steps stored (${v.model})`);
{
  const [c] = asked(/heygen-avatar/, n0);
  ok(c.body.reference_images[0].url.startsWith("https://shared.test/") && c.body.audio.url.startsWith("https://shared.test/") && c.body.resolution === "1080p" && c.body.motion_prompt.length > 100, "HeyGen gets links to the photo and our recording");
  ok(asked(/fishaudio \/voices\/clone/, n0).length === 1 && (await one("SELECT voice_id FROM voices WHERE id = 'default'")).voice_id === "fish-1", "the voice is cloned on its first use");
  ok(!asked(/speech-to-text/, n0).length, "a talking photo needs no word check");
  ok(Math.abs(v.usd - 0.302) < 1e-6 && v.usd < v.limit_usd, `spending recorded ($${v.usd}, limit $${v.limit_usd})`);
  ok((await one("SELECT count(*)::int n FROM films")).n === 1, "HeyGen's hourly count goes up");
}
const dims = probe(stored(v.keys.final), "width,height");
ok(dims === "1080,1920", `final is 1080x1920 (${dims})`);

// poster + browser links
ok(v.keys.poster && existsSync(stored(v.keys.poster)), `poster made (${v.keys.poster})`);
const pw = probe(stored(v.keys.poster), "width");
ok(pw === "360", `poster is 360 px wide (${pw})`);
const L = await import("./links");
const vl = L.videoLinks({ ...v, avatar: "Maria · Car" });
ok(vl.url === `/files/videos/${v.id}/final.mp4?v=0` && vl.file === `maria-car-${v.id}.mp4` && vl.poster.includes("poster.jpg"), `video links (${vl.url}, ${vl.file})`);
await pool.query("UPDATE videos SET keys = keys - 'poster' WHERE id = $1", [v.id]);
await L.backfill(heavy);
ok((await row(v.id)).keys.poster, "backfill remakes a missing poster");
{
  const part = await fileResponse(v.keys.final, null, "bytes=0-99");
  ok(part.status === 206 && part.headers.get("content-length") === "100" && /private/.test(part.headers.get("cache-control")), "players can seek (Range), and no shared cache keeps the clip");
  const shares = (await q("SELECT image_key FROM avatars WHERE id = 1")).map((a) => `shared/${a.image_key}.json`);
  ok(existsSync(stored(shares[0])) && (await fileResponse(shares[0])).status === 404 && (await fileResponse("jobs/x.json")).status === 404, "links and unfinished jobs are not served");
  const m = await mediaResponse(`/media/video/${v.id}/voice`);
  ok(m.status === 200 && m.headers.get("content-type") === "audio/mpeg" && (await mediaResponse("/media/video/9999/final")).status === 404, "/media serves a clip's parts");
}

// a square photo is cropped, not stretched, and the dear backup steps in when the cheap one is down
take = "square.mp4"; down.add("heygen /v1/video/heygen-avatar-6-i2v"); n0 = calls.length;
v = await render(await make("avatar"));
ok(v.model === "wan-2.7" && asked(/heygen-avatar/, n0).length === 2, `HeyGen down: ${v.model} films`);
ok(probe(stored(v.keys.final), "width,height") === "1080,1920", "a square take fills 9:16");
take = "take.mp4"; down.clear(); forgetHealth();

// the voice: forgotten by the service → cloned again; service down → the backup reads
n0 = calls.length; gone = new Set(["fish-1"]);
v = await render(await make("avatar"));
ok(v.keys.final && asked(/fishaudio \/voices\/clone/, n0).length === 1 && asked(/fishaudio \/text-to-speech/, n0).length === 2, "a forgotten voice is cloned again");
n0 = calls.length; down.add("fishaudio /text-to-speech");
v = await render(await make("avatar"));
ok(v.keys.final && asked(/heygen \/voices\/clone/, n0).length === 1 && asked(/heygen \/text-to-speech/, n0).length === 1 && /voice \(HeyGen\)/.test(v.log), "Fish Audio down: HeyGen reads");
down.clear(); gone.clear(); forgetHealth();

// board cells: explicit (script, avatar) pairs, scripts measured once
const pp = await plan({ pairs: [{ script_id: scripts[0].id, avatar_id: 1 }, { script_id: scripts[0].id, avatar_id: 2 }, { script_id: scripts[1].id, avatar_id: 2 }] });
ok(pp.rows.length === 3 && pp.rows[1].avatar_id === 2 && pp.usd > 0, `pairs plan (${pp.rows.length} rows, $${pp.usd.toFixed(2)})`);
const pc = await createVideos({ pairs: [{ script_id: scripts[1].id, avatar_id: 3 }], board_id: 1 });
ok((await row(pc.ids[0])).board_id === 1, "video keeps its board");
await pool.query("DELETE FROM videos WHERE id = ANY($1)", [pc.ids]);
let big = null; try { await plan({ pairs: Array.from({ length: 101 }, (_, i) => ({ script_id: scripts[0].id, avatar_id: (i % 60) + 1 })) }); } catch (e) { big = e.message; }
ok(big && big.includes("100"), "more than 100 cells refused");

// ---------- step times + estimates ----------
ok(v.steps && v.steps.voice?.end && v.steps.film?.end && v.steps.finish?.end, `steps recorded (${Object.keys(v.steps || {}).join(",")})`);
const eta = await import("./eta");
const t13 = eta.total(eta.stepTimes(13, "scene"));
ok(t13 > 300 && t13 < 600, `13 s scene ~${Math.round(t13 / 60)} min`);
ok(eta.batchSeconds([{ secs: 29, engine: "scene" }, { secs: 29, engine: "scene" }]) > eta.total(eta.stepTimes(29, "scene")), "batch takes longer than one video");
ok(eta.batchSeconds(Array(39).fill({ secs: 5, engine: "avatar" })) >= 7200, "39 talking photos wait for HeyGen's hourly limit");
const prg = eta.progress({ status: "running", stage: "filming", words: 47, engine: "scene", steps: { film: { start: Date.now() - 60_000 } } });
ok(prg.pct > 0.1 && prg.pct < 0.95 && prg.left > 60 && prg.label === "Filming", `progress mid-film ${Math.round(prg.pct * 100)}%, ${Math.round(prg.left / 60)} min left`);
ok(eta.progress({ status: "done" }).pct === 1, "done = 100%");
const est2 = await plan({ items: [{ script_id: scripts[0].id }], avatar_ids: [1] });
ok(est2.seconds > 0 && est2.rows[0].seconds > 0, `estimate has time (${Math.round(est2.seconds / 60)} min)`);

// ---------- the scene engine: a video model, then the python fixer, which asks the app for transcripts ----------
const words = (await spoken(scripts[0].text)).spoken.split(" ");
let garble = false, line = Promise.resolve();
const tx = http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => b += d); req.on("end", async () => {
    const path = JSON.parse(b || "{}").path || "";
    const fromTake = /\/(render|cr\d|try|sp|base|cutcheck|splicetest)/.test(path);
    const said = garble && fromTake ? words.map((w, i) => (i % 3 ? "blah" : w)) : words;  // garbled take: 2 of 3 words wrong
    const out = await (line = line.then(() => { // one at a time: `hears` belongs to one file
      hears = () => said.map((w, i) => ({ text: w, start: i * 0.3, end: i * 0.3 + 0.25 }));
      return handleApi("POST", new URL(req.url, "http://x"), JSON.parse(b), new Headers(req.headers));
    }));
    res.statusCode = out.status; res.end(await out.text());
  });
}).listen(0);
await new Promise((r) => tx.on("listening", r));
TX.port = tx.address().port;
n0 = calls.length;
const s = await render(await make("scene"));
ok(s.keys.final && Array.isArray(s.report.unfixed) && s.report.unfixed.length === 0, `scene + fixer: clean report (${JSON.stringify(s.report).slice(0, 120)})`);
ok(asked(/^venice/, n0).length === 1 && s.model === "muse-video-2" && !asked(/heygen-avatar|seedance/, n0).length, `one call to the video model (${s.model})`);
{
  const { body } = asked(/^venice/, n0)[0];
  ok(body.reference_image_urls?.length === 1 && body.reference_audio_urls?.length === 1 && body.aspect_ratio === "9:16" && body.prompt.includes("@Audio1") && !/\{\w+\}/.test(body.prompt),
    "the model gets the photo, our recording and the whole script");
  ok(asked(/speech-to-text/, n0).length > 0 && s.usd > 0.3 && s.usd < s.limit_usd, `the word check counts on the clip's own budget ($${s.usd.toFixed(4)})`);
  const no = await handleApi("POST", new URL("http://x/internal/transcribe?video=9999"), { path: "x" }, new Headers({ "x-tx-token": TX.token }));
  ok(no.status >= 400, "no clip, no transcription");
}

// garbled take: most words wrong after the fix -> wrong_pct over the bad-take line
garble = true;
const gv = await render(await make("scene"));
ok(gv.report.wrong_pct > BAD_TAKE, `garbled take flagged (${Math.round(gv.report.wrong_pct * 100)}% wrong)`);
ok((s.report.wrong_pct || 0) === 0, "clean take has 0% wrong");
garble = false;

// no Venice credits → the talking photo, then the model's own backup on Monid
venice = "broke"; n0 = calls.length;
v = await render(await make("scene"));
ok(v.model === "heygen-avatar-6-turbo" && !asked(/speech-to-text/, n0).length, `Venice has no credits: ${v.model} films, no word check needed`);
down.add("heygen /v1/video/heygen-avatar-6-i2v").add("alibaba /v1/video/wan2.7-i2v"); n0 = calls.length;
const all4 = await make("scene");
await pool.query("UPDATE videos SET limit_usd = 5 WHERE id = $1", [all4]);
v = await render(all4);
ok(/^seedance/.test(v.model) && asked(/^bytedance/, n0).length === 1 && asked(/speech-to-text/, n0).length > 0, `talking photos down too: ${v.model} on ByteDance, words checked`);
{
  const tight = await make("scene");
  await pool.query("UPDATE videos SET limit_usd = 0.05 WHERE id = $1", [tight]);
  n0 = calls.length;
  const e = await render(tight).catch((x) => x);
  const left = await row(tight);
  ok(e.code === "BUDGET" && !asked(/^bytedance|heygen-avatar/, n0).length && left.usd <= 0.05 && left.keys.voice, `the clip's limit stops a dear backup ($${left.usd} of $${left.limit_usd})`);
}
venice = "ok"; down.clear(); forgetHealth();

// resume: a second render of the same row reuses stored steps (no new paid calls)
n0 = calls.length;
await renderVideo({ ...s, keys: { voice: s.keys.voice, raw: s.keys.raw } }, { heavy });
ok(!asked(/text-to-speech|^venice|v1\/video/, n0).length, "resume skips paid steps");

// HeyGen takes 20 clips an hour: the 20th waits for a place, and a cancel ends the wait
{
  const { PER_HOUR } = await import("./films");
  await pool.query("DELETE FROM films");
  await pool.query("INSERT INTO films (at) SELECT now() - interval '10 minutes' FROM generate_series(1, $1)", [PER_HOUR]);
  const w = await make("avatar");
  n0 = calls.length;
  const waiting = render(w).catch((e) => e);
  for (let i = 0; i < 200 && !/clips an hour/.test((await row(w)).log || ""); i++) await new Promise((r) => setTimeout(r, 50));
  ok(/waiting about 50 min/.test((await row(w)).log) && !asked(/heygen-avatar/, n0).length, "a full hour: the clip waits and says how long");
  await pool.query("UPDATE videos SET status = 'canceled' WHERE id = $1", [w]);
  const e = await waiting;
  ok(e.canceled === true && !asked(/v1\/video/, n0).length, "canceling it stops the wait, and no backup is asked");
  await pool.query("DELETE FROM films");
}

// cancel stops before any paid call; retry waits until the worker drops the clip
{
  const c = await make("scene");
  await pool.query("UPDATE videos SET status = 'canceled', holder = 'h1' WHERE id = $1", [c]);
  const nCalls = calls.length;
  let stopped = false;
  try { await renderVideo(await row(c), { heavy, holder: "h1" }); }
  catch (e) { stopped = e.canceled === true; }
  ok(stopped && calls.length === nCalls, "canceled clip makes no paid call");
  const held = await retryVideo(c);
  ok(held.held === true && (await row(c)).status === "canceled", "retry waits while the worker holds the clip");
  await pool.query("UPDATE videos SET holder = NULL WHERE id = $1", [c]);
  const again = await retryVideo(c);
  let left = await row(c);
  ok(again.ok === true && left.status === "queued" && left.attempt === 1, "retry queues once the clip is free");

  await pool.query("UPDATE videos SET status = 'canceled', holder = 'dead', heartbeat_at = now() - interval '10 minutes' WHERE id = $1", [c]);
  await releaseFinishedHolders({ stale: true });
  left = await row(c);
  ok(left.status === "canceled" && left.holder == null, "a stale canceled clip drops its holder and stays canceled");
  await pool.query("UPDATE videos SET status = 'done', holder = 'dead', heartbeat_at = now() - interval '10 minutes' WHERE id = $1", [c]);
  await releaseFinishedHolders({ stale: true });
  left = await row(c);
  ok(left.status === "done" && left.holder == null, "a stale finished clip drops its holder and stays finished");
  await pool.query("UPDATE videos SET holder = 'live', heartbeat_at = now() WHERE id = $1", [c]);
  await releaseFinishedHolders({ stale: true });
  ok((await row(c)).holder === "live", "a clip that is still stopping keeps its holder");
  await releaseFinishedHolders({ stale: false });
  left = await row(c);
  ok(left.status === "done" && left.holder == null, "boot clears a finished holder without queueing the clip");
}

// a new take gets a new spending limit on top of what the clip has cost
{
  const old = await row(s.id);
  await pool.query("UPDATE videos SET status = 'done' WHERE id = $1", [s.id]);
  const r = await handleApi("POST", new URL(`http://x/api/videos/${s.id}/rerender`), {}, new Headers());
  ok(r.status === 400 && (await row(s.id)).status === "done", "a new take without confirm is refused");
  const y = await handleApi("POST", new URL(`http://x/api/videos/${s.id}/rerender`), { confirm: true }, new Headers());
  const now = await row(s.id);
  ok(y.status === 200 && now.attempt === old.attempt + 1 && now.limit_usd > old.limit_usd && now.usd === old.usd && !now.keys.raw, `a new take raises the limit ($${old.limit_usd} to $${now.limit_usd})`);
  await pool.query("UPDATE videos SET status = 'done' WHERE id = $1", [s.id]);
}

// a failed fix still deletes its scratch dir (spliced.mp4 and wavs)
{
  const lines = execFileSync("python3", ["-c", `
import os, sys, tempfile
sys.path.insert(0, "engine")
import fix_words
seen = []
real = tempfile.mkdtemp
def spy():
    d = real()
    seen.append(d)
    return d
tempfile.mkdtemp = spy
script = os.path.join(sys.argv[1], "fix-script.txt")
open(script, "w").write("hello there\\n")
try:
    fix_words.fix("missing.mp4", "missing.mp3", script, os.path.join(sys.argv[1], "fix-out.mp4"))
except Exception:
    pass
print(seen[0] if seen else "none")
print("gone" if seen and not os.path.isdir(seen[0]) else "left")
`, T], { cwd: process.cwd() }).toString().trim().split("\n");
  ok(lines.at(-1) === "gone", `fixer scratch dir removed (${lines.at(-1)})`);
}

// HTTP: the server's board API, links in /api/state, /files (own process, own in-memory DB, no worker, no keys)
{
  const { spawn } = await import("node:child_process");
  const port = 39000 + Math.floor(Math.random() * 900);
  const srv = spawn(process.execPath, ["--import", "tsx", "packages/core/src/http.ts"], { cwd: process.cwd(), env: { ...process.env, PORT: String(port), NO_WORKER: "1",
    FILES_DIR: join(T, "storage2"), WORK_DIR: join(T, "work2") }, stdio: ["ignore", "pipe", "pipe"] });
  let srvErr = ""; srv.stderr.on("data", (d) => srvErr += d);
  const u = (p) => `http://127.0.0.1:${port}${p}`;
  const J = async (p, body, method) => { const r = await fetch(u(p), body !== undefined || method ? { method: method || "POST", headers: { "content-type": "application/json" }, body: body !== undefined ? JSON.stringify(body) : undefined } : {}); return { status: r.status, d: await r.json() }; };
  for (let i = 0; i < 100; i++) { try { if ((await fetch(u("/health"))).ok) break; } catch {} await new Promise((r) => setTimeout(r, 200)); }
  let st; for (let i = 0; i < 150; i++) { st = (await J("/api/state")).d; if (st.avatars?.length === 65 && st.avatars.every((a) => a.thumb !== a.img)) break; await new Promise((r) => setTimeout(r, 400)); }
  ok(st.avatars.length === 65 && st.avatars[0].thumb.startsWith("/files/") && !("image_key" in st.avatars[0]), `state has avatar links, no keys (${st.avatars[0].thumb})`);
  const th = await fetch(u(st.avatars[0].thumb));
  ok(th.ok && th.headers.get("content-type") === "image/jpeg", "/files serves the thumb");
  ok((await fetch(u("/files/../server.mjs"))).status >= 400 && (await fetch(u("/files/avatars/%2e%2e/%2e%2e/package.json"))).status >= 400, "/files refuses ..");
  for (let i = 0; i < 50 && (await J("/api/busy")).d.busy; i++) await new Promise((r) => setTimeout(r, 200));
  ok((await J("/api/busy")).d.busy === false, "busy is false once the avatars are in");
  const nb = (await J("/api/boards", { name: "Test board", avatar_ids: [1, 2, 2] })).d;
  const add = (await J(`/api/boards/${nb.id}/scripts`, { texts: ["First script. Click the link.", "Second script here. Click the link."] })).d;
  ok(add.added === 2, "board: 2 pasted scripts added");
  const bd = (await J(`/api/boards/${nb.id}`)).d;
  ok(bd.scripts.length === 2 && bd.avatars.length === 2 && bd.avatars[0].thumb && Array.isArray(bd.cells), `board grid ${bd.scripts.length}x${bd.avatars.length}`);
  const be = (await J("/api/estimate", { pairs: bd.scripts.flatMap((s) => bd.avatars.map((a) => ({ script_id: s.id, avatar_id: a.id }))), engine: "avatar" })).d;
  ok(be.rows?.length === 4 && be.usd > 0 && be.max_usd > be.usd, `board estimate 4 cells, $${be.usd?.toFixed(2)} (at most $${be.max_usd?.toFixed(2)})`);
  const nv = (await J("/api/videos", { pairs: [{ script_id: bd.scripts[0].id, avatar_id: 1 }], board_id: nb.id })).status;
  ok(nv === 400, "generate without confirm is refused");
  ok((await J("/api/voices/default/clone", {})).status === 400, "a voice is cloned only with its owner's permission");
  await J(`/api/boards/${nb.id}`, { name: "Renamed", avatar_ids: [2] }, "PATCH");
  const b2 = (await J(`/api/boards/${nb.id}`)).d;
  ok(b2.name === "Renamed" && b2.avatars.length === 1 && b2.scripts.length === 2, "board rename + remove column keeps rows");
  await J(`/api/boards/${nb.id}`, { name: "Name only" }, "PATCH");
  const b3 = (await J(`/api/boards/${nb.id}`)).d;
  ok(b3.name === "Name only" && b3.scripts.length === 2 && b3.avatars.length === 1, "name-only patch keeps rows and columns");
  const made = await J("/api/videos", { pairs: [{ script_id: b3.scripts[0].id, avatar_id: 1 }], board_id: nb.id, engine: "avatar", confirm: true });
  const vid = made.d.ids && made.d.ids[0];
  ok(made.status === 200 && vid, "confirmed generate queues a clip");
  ok((await J("/api/busy")).d.busy === true, "a queued clip keeps the container awake");
  ok((await J(`/api/videos/${vid}/cancel`)).status === 404, "cancel without a body is not found");
  ok((await J(`/api/videos/${vid}/cancel`, {})).status === 200, "cancel POST");
  ok((await J(`/api/videos/${vid}`)).d.status === "canceled", "clip is canceled");
  ok((await J(`/api/videos/${vid}/retry`)).status === 404, "retry without a body is not found");
  ok((await J(`/api/videos/${vid}/retry`, {})).d.ok === true, "retry POST");
  ok((await J(`/api/videos/${vid}`)).d.status === "queued", "retry queues the clip");
  ok((await fetch(u("/health"))).ok, "health");
  ok((await fetch(u("/api/health"))).ok, "api health");
  srv.kill();
  if (fails) console.log(srvErr.slice(-2000));
}

console.log(fails ? `\n${fails} FAILED\n${warned.slice(-30).join("\n")}` : "\nall passed");
fakeSite.close(); tx.close();
process.exit(fails ? 1 : 0);
