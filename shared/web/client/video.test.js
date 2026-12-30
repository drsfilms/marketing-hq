// Offline: node --test client/video.test.js. It tests the copy that app.mjs makes, because models.json is part of it.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { prepare } from "../app.mjs";

const dir = mkdtempSync(join(tmpdir(), "client-"));
process.env.FILES_DIR = join(dir, "files");
delete process.env.FILES_URL;
prepare(dir);
const at = (file) => pathToFileURL(join(dir, "packages/client", file)).href;
const { Budget, forgetHealth, runFirst, timing } = await import(at("index.js"));
const { film, forgetQuotes, makeVideo, talkingPhoto, video, videoUsd } = await import(at("video.js"));
timing.second = 0;

const real = globalThis.fetch;
after(() => { globalThis.fetch = real; rmSync(dir, { recursive: true, force: true }); });

const MP4 = Buffer.from("0000001866747970", "hex"), CLIP = { headers: { "content-type": "video/mp4" } };
let calls, queue, retrieve, monid, quotes;
beforeEach(() => {
  calls = []; quotes = 0; forgetHealth(); forgetQuotes();
  rmSync(process.env.FILES_DIR, { recursive: true, force: true });
  queue = (b) => Response.json({ model: b.model, queue_id: "q1" });
  let n = 0;
  retrieve = () => (n++ ? new Response(MP4, CLIP) : Response.json({ status: "PROCESSING" }));
  monid = () => ({ status: "COMPLETED", output: { video_url: "https://vid.test/a" }, cost: { value: 0.6 } });
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "vid.test") return new Response(MP4);
    const b = JSON.parse(init.body);
    if (u.pathname.endsWith("/video/quote")) { quotes++; return Response.json({ quote: parseInt(b.duration) * (b.model.startsWith("muse") ? 0.05 : 0.13) }); }
    if (u.pathname.endsWith("/video/queue")) { calls.push({ venice: b.model, b }); return queue(b); }
    if (u.pathname.endsWith("/video/retrieve")) { calls.push({ retrieve: b.queue_id }); return retrieve(b); }
    calls.push({ monid: b.endpoint, b: b.input.body, maxCost: b.maxCost });
    return Response.json({ runId: "r", ...monid(b) });
  };
});
const error = (status, body = {}) => () => Response.json(body, { status });
const asked = () => calls.map((c) => c.venice || c.b?.model || c.monid?.split("/").pop()).filter(Boolean);
const jobs = () => { try { return readdirSync(join(process.env.FILES_DIR, "jobs")); } catch { return []; } };
const CLIP10 = { prompt: "@Image1 says @Audio1", images: ["https://x.test/me.jpg"], audio: "https://x.test/a.mp3", seconds: 10 };

test("the step's model on Venice, waited for, at its live price", async () => {
  const budget = new Budget(1);
  const r = await makeVideo(CLIP10, { key: "k", budget });
  assert.deepEqual([r.provider, r.model, r.usd, budget.usd, r.data.equals(MP4)], ["venice", "muse-video-2", 0.5, 0.5, true]);
  assert.deepEqual(calls[0].b, { model: "muse-video-2-reference-to-video", duration: "10s", resolution: "720p", aspect_ratio: "9:16", prompt: CLIP10.prompt, reference_image_urls: CLIP10.images, reference_audio_urls: [CLIP10.audio] });
  assert.equal(calls.filter((c) => c.retrieve).length, 2);
  assert.deepEqual(jobs(), []);
  assert.equal(await videoUsd({ seconds: 10 }), 0.5);
  await makeVideo({ prompt: "x", firstFrame: "https://x.test/me.jpg", seconds: 5, model: "seedance-2.5", sound: false });
  const { b } = calls.findLast((c) => c.venice);
  assert.deepEqual([b.model, b.image_url, b.audio, b.aspect_ratio, b.reference_image_urls], ["seedance-2-5-image-to-video-basic", "https://x.test/me.jpg", false, undefined, undefined]);
});

test("a restarted job waits for the clip that is already being made", async () => {
  retrieve = error(500);
  const wait = runFirst((await video(CLIP10, { key: "k" })).slice(0, 1).map((r) => ({ ...r, timeout: 0.05 })));
  await assert.rejects(wait, { code: "WAIT_TIMEOUT" });
  assert.equal(jobs().length, 1);
  calls = []; forgetHealth();
  retrieve = () => new Response(MP4, CLIP);
  assert.equal((await makeVideo(CLIP10, { key: "k" })).provider, "venice");
  assert.deepEqual(calls, [{ retrieve: "q1" }]);
  assert.deepEqual(jobs(), []);
});

test("no credits: the backup model on Monid, billed by the token", async () => {
  queue = error(402);
  const r = await makeVideo(CLIP10);
  assert.deepEqual([r.provider, r.model, r.usd], ["monid", "seedance-2.5", 0.6]);
  const c = calls.at(-1);
  assert.ok(c.maxCost > 1.0323 && c.maxCost < 1.1, `${c.maxCost}`); // Monid's own estimate on 2026-12-29: $1.032283
  assert.deepEqual([c.b.duration, c.b.ratio, c.b.resolution, c.b.omni_reference_task_type, c.b.content.map((x) => x.role || x.type)], [10, "9:16", "480p", "reference", ["text", "reference_image", "reference_audio"]]);
});

test("a refusal stops the step, unless the model only takes no real faces", async () => {
  queue = error(422, { error: "blocked by the content policy" });
  await assert.rejects(makeVideo(CLIP10), { code: "REFUSED" });
  assert.equal(calls.length, 1);
  calls = []; forgetHealth();
  queue = (b) => (b.model.startsWith("muse") ? Response.json({ error: "the input image may contain a real person" }, { status: 422 }) : Response.json({ model: b.model, queue_id: "q2" }));
  const r = await makeVideo(CLIP10);
  assert.deepEqual([r.provider, r.model], ["venice", "seedance-2.5"]);
});

test("a clip that fails at Venice and is paid back costs nothing", async () => {
  retrieve = error(500, { error: "failed", credits_refunded: 50 });
  const budget = new Budget(5);
  assert.equal((await makeVideo(CLIP10, { key: "k", budget })).provider, "monid");
  assert.equal(budget.usd, 0.6);
  assert.deepEqual(jobs(), []);
});

test("a talking photo: the cheap one, its better twin, and Wan for a short one", async () => {
  const o = { image: "https://x.test/me.jpg", audio: "https://x.test/a.mp3", seconds: 12.3, prompt: "calm" };
  assert.deepEqual(talkingPhoto(o).map((r) => [r.label || r.provider, +r.maxCost.toFixed(2)]), [["heygen-avatar-6-turbo", 0.7], ["heygen-avatar-6", 1.4], ["wan-2.7", 1.3]]);
  assert.equal(talkingPhoto({ ...o, seconds: 20 }).length, 2);
  monid = (b) => (b.input.body.model === "heygen-avatar-6-turbo" ? { status: "FAILED", reason: "down", cost: { value: 0 } } : { status: "COMPLETED", output: { video_url: "https://vid.test/a" }, cost: { value: 1.2 } });
  const r = await film(talkingPhoto(o), { key: "k" });
  assert.deepEqual([r.model, r.usd, r.data.equals(MP4)], ["heygen-avatar-6", 1.2, true]);
  assert.deepEqual(asked(), ["heygen-avatar-6-turbo", "heygen-avatar-6"]);
  assert.deepEqual(calls[0].b, { model: "heygen-avatar-6-turbo", resolution: "1080p", audio: { type: "url", url: o.audio }, reference_images: [{ type: "url", url: o.image }], motion_prompt: "calm" });
});

test("bad options, and Venice's price list out of reach", async () => {
  await assert.rejects(video({ prompt: "x", seconds: 31 }), /4 to 30/);
  await assert.rejects(video({ prompt: "x", seconds: 5, model: "krea-3" }), /no such video model/);
  await video(CLIP10); await video(CLIP10);
  assert.equal(quotes, 2, "one quote for each model, then remembered");
  forgetQuotes();
  const mine = globalThis.fetch;
  globalThis.fetch = (url, init) => (String(url).includes("/video/quote") ? Promise.reject(new TypeError("offline")) : mine(url, init));
  assert.deepEqual((await video(CLIP10)).map((r) => r.provider), ["bytedance"]);
});
