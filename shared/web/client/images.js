// Making, editing and cutting out images. Which model a step uses, and in which order the providers are asked, is in
// models.json: `app.mjs` copies shared/models.json here, with the project's marketing-models.json laid over it. The
// Python skills read the same two files through shared/media.py.
//
// Venice is a membership: its price counts against a job's limit like any other, but it is paid with credits. TopView is
// not here, because its plan credits do not count for its API. The input images are https links (`share()` in files.js).
// Monid's answers are links that expire, so `makeImage` downloads them at once. No answer was seen in a paid run yet:
// they are read by the names in the documentation.
import { CallError, runFirst } from "./index.js";
import { download, linkIn } from "./files.js";
import config from "./models.json" with { type: "json" };
import { first, unreadable } from "./steps.js";

export const CUTOUT_USD = 0.048;
const VENICE = "https://api.venice.ai/api/v1";
const REFUSED = /polic|moderat|sensitive|nsfw|safety|prohibited|violat/i;

const titled = (id) => id.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
/**
 * What an app can offer: { id: { label, step, resolution } }. First the model of each step, then the other image models.
 * An image of one of them is made with `makeImage({ model: id })`.
 */
export function imageModels(steps = ["ad.draft", "ad.final"]) {
  const out = {};
  for (const step of steps) {
    const { model, resolution } = config.steps[step];
    out[model] ??= { label: titled(model), step, resolution: resolution || config.models[model].resolution };
  }
  for (const [id, m] of Object.entries(config.models)) if (m.kind === "image") out[id] ??= { label: titled(id), step: undefined, resolution: m.resolution };
  return out;
}

const RATIOS = ["1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"];
const ratioOf = (w, h, ratios = RATIOS) => {
  const off = (r) => { const [a, b] = r.split(":"); return Math.abs(Math.log(a / b / (w / h))); };
  return ratios.filter((r) => /^\d+:\d+$/.test(r)).reduce((best, r) => (off(r) < off(best) ? r : best));
};
/** The same shape within Seedream's lowest price: 921,600 to 2,601,123 pixels. */
export function seedreamSize(w, h) {
  const px = w * h, s = px < 925_000 ? Math.sqrt(925_000 / px) : px > 2_600_000 ? Math.sqrt(2_595_000 / px) : 1;
  return `${Math.round(w * s)}x${Math.round(h * s)}`;
}

const link = (o) => ({ url: linkIn(o) || unreadable(o, "an image link") });

// Venice's live prices and shapes: model id → { pricing, constraints }. Public and free. Kept for an hour.
let live = { at: 0 };
/** For tests. */
export const forgetPrices = () => { live = { at: 0 }; };
function veniceModels() {
  if (Date.now() - live.at > 3_600_000) {
    const ask = async (type) => {
      const r = await fetch(`${VENICE}/models?type=${type}`, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(`Venice's price list: HTTP ${r.status}`);
      return (await r.json()).data.map((m) => [m.id, m.model_spec]);
    };
    const mine = live = { at: Date.now(), models: Promise.all(["image", "inpaint"].map(ask)).then((lists) => new Map(lists.flat())) };
    mine.models.catch(() => { if (live === mine) live = { at: Date.now() - 3_540_000, models: mine.models }; }); // asked again in a minute
  }
  return live.models;
}
const veniceUsd = (spec, resolution, inputs) => {
  const usd = spec?.pricing?.resolutions?.[resolution]?.usd;
  const more = spec?.pricing?.inputImages;
  return usd === undefined ? undefined : usd + Math.max(0, inputs - (more?.included || 0)) * (more?.additional?.usd || 0);
};

// One paid request to Venice. It has no idempotency key, so a lost answer counts as spent and is not asked for again.
async function venice(path, body, usd, timeout) {
  const key = process.env.VENICE_API_KEY?.trim(); // on Cloudflare the Worker adds it
  let r, data;
  try {
    r = await fetch(VENICE + path, {
      method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(timeout * 1000),
      headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }) },
    });
    data = Buffer.from(await r.arrayBuffer());
  } catch (e) {
    const never = ["ENOTFOUND", "ECONNREFUSED", "EAI_AGAIN"].includes(e.cause?.code);
    throw new CallError(`Venice did not answer: ${e.cause?.code || e.message}`, { retry: true, code: never ? "OFFLINE" : "UNREACHABLE" });
  }
  const type = r.headers.get("content-type") || "";
  if (r.ok) {
    if (r.headers.get("x-venice-is-content-violation") === "true") throw new CallError("Venice refused the content", { usd, code: "REFUSED", fatal: true });
    if (!type.startsWith("image/")) throw new CallError(`Venice answered ${type} instead of an image`, { usd });
    return { output: { data }, usd };
  }
  let d;
  try { d = JSON.parse(data); } catch { d = {}; }
  const why = `${d.code || ""} ${typeof d.error === "string" ? d.error : JSON.stringify(d.error || "")}`.trim().slice(0, 300);
  if (r.status === 402 || (r.status === 401 && d.code !== "PRO_ONLY_MODEL")) {
    throw new CallError(`Venice is passed over: ${r.status === 402 && !("x402Version" in d) ? "out of credits" : "no valid key"}`, { code: "PROVIDER_OUT" });
  }
  throw new CallError(`Venice ${r.status}: ${why}`, r.status === 422 ? { code: "REFUSED", fatal: true } : { retry: r.status === 429 || r.status >= 500 });
}

const MONID = {
  "/v1/image/seedream-5.5": ({ prompt, images, width, height }) => ({
    body: { prompt, size: seedreamSize(width, height), output_format: "png", background: "opaque", ...(images.length && { image: images }) },
    usd: 0.02 + 0.008 * images.length,
  }),
  "/v1/image/nano-banana-2.1": ({ prompt, images, width, height, resolution }) => ({
    body: { prompt, image_size: resolution, aspect_ratio: ratioOf(width, height), ...(images.length && { images }) },
    usd: ({ "1K": 0.0562, "2K": 0.073 }[resolution] || 0.13) + 0.0017 * images.length,
  }),
};
MONID["/v1/image/nano-banana-2.1-edit"] = MONID["/v1/image/nano-banana-2.1"];

/**
 * One image from a prompt and up to 10 input images: the routes for `runFirst`. The step's model on every provider, then
 * its backup model on every provider.
 *
 * step        "ad.draft", "ad.final", … in models.json. `model` picks another model than the step's.
 * keepShape   an edit of the first input image that keeps its proportions.
 *
 * The answer may have another shape than width × height: each model has its own list, and the nearest is taken.
 */
export async function image({ step = "ad.draft", model, prompt, images = [], width = 1080, height = 1080, keepShape = false }) {
  const plan = config.steps[step];
  if (!plan) throw new Error(`no such step: ${step}`);
  if (model && config.models[model]?.kind !== "image") throw new Error(`no such image model: ${model}`);
  const providers = plan.providers || config.providers;
  const offers = providers.includes("venice") ? await veniceModels().catch((e) => { console.warn(`Venice is passed over: ${e.message}`); }) : undefined;
  const routes = [], n = images.length, seen = new Set();
  const wanted = (!model || model === plan.model) && plan.resolution;
  for (let id = model || plan.model; id && !seen.has(id); id = config.models[id].fallback) {
    seen.add(id);
    const m = config.models[id], resolution = wanted || m.resolution;
    for (const p of providers) {
      const name = m[p]?.[n ? "refs" : "text"];
      if (p === "venice" && name) {
        const spec = offers?.get(name), usd = veniceUsd(spec, resolution, n);
        if (usd === undefined) continue;
        const shape = keepShape && n ? "auto" : ratioOf(width, height, spec.constraints?.aspectRatios);
        const body = n
          ? { modelId: name, prompt, images, aspect_ratio: shape, resolution, output_format: "png" }
          : { model: name, prompt, aspect_ratio: shape, resolution, format: "png", return_binary: true, hide_watermark: true };
        routes.push({
          provider: "venice", endpoint: name, maxCost: usd, timeout: 300, refused: REFUSED,
          send: ({ timeout }) => venice(n ? "/image/multi-edit" : "/image/generate", body, usd, timeout),
        });
      } else if (p === "monid" && MONID[name]) {
        const { body, usd } = MONID[name]({ prompt, images, width, height, resolution });
        routes.push({ provider: m.monid.provider, endpoint: name, body, maxCost: usd * 1.15, timeout: 300, refused: REFUSED, pick: link });
      }
    }
  }
  if (!routes.length) throw new Error(`no provider can make ${model || plan.model} now`);
  return routes;
}

/** One image → { data: Buffer, usd, model: the provider's name for it, provider }. */
export async function makeImage(options, { key, budget } = {}) {
  const { output, usd, route } = await runFirst(await image(options), { key, budget });
  return { data: output.data || await download(output.url), usd, provider: route.send ? "venice" : "monid", model: route.endpoint };
}

/** What one image usually costs, in US dollars, at the provider that is asked first. */
export async function imageUsd(options) {
  const [route] = await image({ prompt: "x", ...options, images: Array(options.inputs || 0).fill("https://example.com/x.png") });
  return route.send ? route.maxCost : route.maxCost / 1.15;
}

/**
 * The subject of a picture on a transparent background → { url, box, base }.
 *   box   where the cutout sits in the picture, [left, top, right, bottom] from 0 to 1; undefined = the whole picture
 *   base  the same picture without the subject, its place painted in. Only the first route gives one.
 */
export function cutout({ image: source, subject = "the main subject", width, height }) {
  return [
    {
      provider: "bytedance", endpoint: "/v1/image/seedream-5.5-layers",
      body: { image: source, prompt: `Separate ${subject} from everything else. One layer only: ${subject}.`, size: "1.5K", output_format: "png", layer_decomposition_options: { max_images: 2 } },
      maxCost: 0.0552, timeout: 420,
      pick(o) {
        const rows = [];
        (function walk(x) {
          if (!x || typeof x !== "object") return;
          if (!Array.isArray(x) && ("z_index" in x || "bounding_box" in x)) rows.push(x);
          else Object.values(x).forEach(walk);
        })(o);
        const top = rows.filter((r) => r.bounding_box && r.z_index !== 0).sort((a, b) => b.z_index - a.z_index)[0];
        if (!top || !linkIn(top)) unreadable(o, "a layer");
        const box = first(top, "bounding_box.normalized");
        const base = rows.find((r) => r !== top && (r.z_index === 0 || !r.bounding_box));
        return { url: linkIn(top), box: box?.length === 4 ? box.map((v) => v / 1000) : unreadable(top, "bounding_box"), base: base && linkIn(base) };
      },
    },
    {
      provider: "topaz", endpoint: "/image/remove-background",
      body: { image_url: source, source_width: width, source_height: height, model: "Object" },
      maxCost: 0.115, timeout: 300, pick: link,
    },
  ];
}
