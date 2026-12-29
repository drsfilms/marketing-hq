// Video clips. Which model a step uses, and in which order the providers are asked, is in models.json, as for images.js.
//
//   const { data, usd } = await makeVideo({ step: "ugc.clip", prompt, images: [photo], audio, seconds: 12, aspect: "9:16" }, { key, budget });
//   const { data } = await film(talkingPhoto({ image, audio, seconds }), { key, budget });
//
// The input files are https links (`share()` in files.js). A prompt names them @Image1, @Image2 … and @Audio1. No answer
// was seen in a paid run yet: they are read by the names in the documentation.
import { createHash } from "node:crypto";
import { CallError, runFirst, timing } from "./index.js";
import { download, get, linkIn, put, remove } from "./files.js";
import config from "./models.json" with { type: "json" };
import { unreadable } from "./steps.js";
import { VENICE, venice } from "./venice.js";

// A model that takes no photo of a real-looking person says so in the words of a refusal. That is about the model, not
// about the content, so the next model is asked.
const FACE = /real[- ]?(?:human|person|people|face)|human face|\bface|likeness|portrait/i;
const REFUSED = { test: (why) => /polic|moderat|sensitive|nsfw|safety|prohibited|violat/i.test(why) && !FACE.test(why) };

const link = (o) => (typeof o?.video_url === "string" && o.video_url) || linkIn(o) || unreadable(o, "a video link");

// Venice's live price of a clip. Public and free. Kept for an hour.
const quotes = new Map();
/** For tests. */
export const forgetQuotes = () => quotes.clear();
function quote(body) {
  const id = JSON.stringify(body), known = quotes.get(id);
  if (known?.until > Date.now()) return known.usd;
  const usd = fetch(`${VENICE}/video/quote`, { method: "POST", body: id, headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15_000) })
    .then(async (r) => (r.ok ? Number((await r.json()).quote) || undefined : undefined))
    .catch((e) => { console.warn(`Venice is passed over: ${e.cause?.code || e.message}`); });
  quotes.set(id, { usd, until: Date.now() + 3_600_000 });
  void usd.then((v) => { if (v === undefined) quotes.set(id, { usd, until: Date.now() + 60_000 }); });
  return usd;
}

// A clip takes minutes at Venice, and there is no idempotency key. So the job's id is kept in a file until the clip is
// here: the same `key` after a restart waits for that job instead of paying for another one.
async function onVenice(body, { key, usd, timeout }) {
  const file = key && `jobs/venice-${createHash("sha256").update(JSON.stringify([key, body])).digest("hex").slice(0, 32)}.json`;
  const saved = file && await get(file);
  let job = saved && JSON.parse(saved.toString("utf8"));
  if (!job) {
    try {
      const d = JSON.parse((await venice("/video/queue", body, { timeout: 120 })).data);
      if (!d.queue_id) throw new CallError(`Venice gave no job: ${JSON.stringify(d).slice(0, 200)}`);
      job = { id: d.queue_id, model: d.model || body.model, url: d.download_url };
    } catch (e) {
      throw e.code === "REFUSED" && FACE.test(e.message) ? new CallError(e.message) : e;
    }
    if (file) await put(file, Buffer.from(JSON.stringify(job)));
  }
  const drop = () => file && remove(file).catch(() => {});
  for (const end = Date.now() + timeout * 1000; Date.now() < end; await new Promise((done) => setTimeout(done, 8 * timing.second))) {
    let r;
    try {
      r = await venice("/video/retrieve", { model: job.model, queue_id: job.id }, { timeout: 300 });
    } catch (e) {
      if (e.retry && !e.refunded) continue; // the job itself is still there
      if (e.code !== "PROVIDER_OUT") await drop();
      throw new CallError(e.message, { code: e.code === "REFUSED" ? "REFUSED" : undefined, fatal: e.code === "REFUSED" && !FACE.test(e.message), usd: e.refunded || e.code === "REFUSED" ? 0 : usd });
    }
    if (r.type.startsWith("video/")) { await drop(); return { output: { data: r.data }, usd }; }
    const d = JSON.parse(r.data);
    if (d.status === "COMPLETED") {
      const url = job.url || linkIn(d);
      if (!url) throw new CallError("Venice says the clip is ready but gave no file", { usd });
      const data = await download(url);
      await drop();
      return { output: { data }, usd };
    }
    if (/FAIL|ERROR|CANCEL/i.test(d.status || "")) { await drop(); throw new CallError(`Venice: the clip failed: ${JSON.stringify(d).slice(0, 200)}`); }
  }
  throw new CallError(`Venice is still at it after ${timeout} s`, { retry: true, code: "WAIT_TIMEOUT" });
}

// Seedance is billed by the token: pixels × (24 frames a second + 1) / 1024.
const PIXELS = { "480p": 409_920, "720p": 921_600, "1080p": 2_073_600 };
const seedance = (rate) => ({ prompt, images, firstFrame, audio, seconds, aspect, sound, resolution }) => ({
  body: {
    content: [
      { type: "text", text: prompt },
      ...(firstFrame ? [{ type: "image_url", image_url: { url: firstFrame }, role: "first_frame" }] : images.map((url) => ({ type: "image_url", image_url: { url }, role: "reference_image" }))),
      ...(audio && !firstFrame ? [{ type: "audio_url", audio_url: { url: audio }, role: "reference_audio" }] : []),
    ],
    resolution, duration: seconds, ratio: firstFrame ? "adaptive" : aspect, generate_audio: sound, watermark: false, output_format: "mp4",
    ...(!firstFrame && (images.length || audio) && { omni_reference_task_type: "reference" }),
  },
  usd: (PIXELS[resolution] * (24 * seconds + 1)) / 1024 / 1e6 * rate,
});
const MONID = { "/v1/video/seedance-2.5": seedance(10.7), "/v1/video/seedance-2.5-flash": seedance(7) };

/** The model that a step asks first. */
export const videoModel = (step = "ugc.clip") => config.steps[step].model;

/**
 * One clip: the routes for `runFirst`. The step's model on every provider, then its backup model on every provider.
 *
 * step        "ugc.clip", "story.clip" in models.json. `model` picks another model than the step's.
 * images      pictures that show who and what is in the clip. `firstFrame` instead: the clip starts with this picture.
 * audio       a recording whose voice and timing the clip follows.
 * seconds     whole seconds, 4 to 30.
 * key         what a restarted job builds again. Without it a clip that was still being made is paid for twice.
 */
export async function video({ step = "ugc.clip", model, prompt, images = [], firstFrame, audio, seconds, aspect = "9:16", sound = true }, { key } = {}) {
  const plan = config.steps[step];
  if (!plan) throw new Error(`no such step: ${step}`);
  if (model && config.models[model]?.kind !== "video") throw new Error(`no such video model: ${model}`);
  if (!Number.isInteger(seconds) || seconds < 4 || seconds > 30) throw new Error(`a clip has 4 to 30 whole seconds, not ${seconds}`);
  const mode = firstFrame ? "first_frame" : "refs", routes = [], seen = new Set();
  const wanted = (!model || model === plan.model) && plan.resolution;
  for (let id = model || plan.model; id && !seen.has(id); id = config.models[id].fallback) {
    seen.add(id);
    const m = config.models[id], resolution = wanted || m.resolution;
    for (const p of plan.providers || config.providers) {
      if (p === "venice" && m.venice?.[mode]) {
        const base = { model: m.venice[mode], duration: `${seconds}s`, resolution, ...(!firstFrame && { aspect_ratio: aspect }), ...(m.can_mute && !sound && { audio: false }) };
        const usd = await quote(base);
        if (usd === undefined) continue;
        const body = { ...base, prompt, ...(firstFrame ? { image_url: firstFrame } : { reference_image_urls: images, ...(audio && { reference_audio_urls: [audio] }) }) };
        routes.push({ provider: "venice", endpoint: base.model, label: id, maxCost: usd, timeout: 1800, send: ({ timeout }) => onVenice(body, { key, usd, timeout }) });
      } else if (p === "monid" && MONID[m.monid?.[mode]]) {
        const { body, usd } = MONID[m.monid[mode]]({ prompt, images, firstFrame, audio, seconds, aspect, sound, resolution });
        routes.push({ provider: m.monid.provider, endpoint: m.monid[mode], label: id, body, maxCost: usd * 1.05, timeout: 1800, refused: REFUSED, pick: (o) => ({ url: link(o) }) });
      }
    }
  }
  if (!routes.length) throw new Error(`no provider can make ${model || plan.model} now`);
  return routes;
}

export const TALKING_USD = 0.05; // a second
/**
 * A photo of a person or a character that speaks a recording, lips and all → routes. The words are the recording's own,
 * at its length and in the photo's shape. HeyGen Avatar 6 Turbo, $0.05 a second at 1080p; backups at $0.10: Avatar 6, and
 * Wan 2.7 for at most 15 seconds. HeyGen takes 20 clips an hour. Only use a real person's photo with their permission.
 */
export function talkingPhoto({ image, audio, seconds, prompt }) {
  const whole = Math.ceil(seconds), pick = (o) => ({ url: link(o) });
  const heygen = (model, usd) => ({
    provider: "heygen", endpoint: "/v1/video/heygen-avatar-6-i2v", label: model, maxCost: usd * (whole + 1), timeout: 1800, refused: REFUSED, pick,
    body: { model, resolution: "1080p", audio: { type: "url", url: audio }, reference_images: [{ type: "url", url: image }], ...(prompt && { motion_prompt: prompt.slice(0, 1200) }) },
  });
  return [
    heygen("heygen-avatar-6-turbo", TALKING_USD), heygen("heygen-avatar-6", 0.1),
    whole <= 15 && {
      provider: "alibaba", endpoint: "/v1/video/wan2.7-i2v", label: "wan-2.7", maxCost: 0.1 * Math.max(2, whole), timeout: 1800, refused: REFUSED, pick,
      body: { prompt: prompt || "The person talks to the camera.", media: [{ type: "first_frame", url: image }, { type: "driving_audio", url: audio }], resolution: "720P", duration: Math.max(2, whole), prompt_extend: false, watermark: false },
    },
  ].filter(Boolean);
}

/** Ask the routes in order and fetch the clip → { data: Buffer, usd, provider, model }. */
export async function film(routes, { key, budget } = {}) {
  const { output, usd, route } = await runFirst(routes, { key, budget });
  return { data: output.data || await download(output.url), usd, provider: route.provider === "venice" ? "venice" : "monid", model: route.label };
}

/** One clip → { data: Buffer, usd, provider, model }. */
export const makeVideo = async (options, how = {}) => film(await video(options, how), how);

/** What a clip usually costs, in US dollars, at the provider that is asked first. */
export async function videoUsd(options) {
  const [route] = await video({ prompt: "x", images: ["https://example.com/x.png"], ...options });
  return route.provider === "venice" ? route.maxCost : route.maxCost / 1.05;
}
