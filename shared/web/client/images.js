// Making and editing images, each step with a backup from another company. Like steps.js: a step returns the routes for
// `runFirst`. The input images are https links (`share()` in files.js); the answers are links that expire within a day
// or a week, so `download()` them at once. Prices are Monid's own estimates of 2026-12-29. No answer was seen in a paid
// run yet: they are read by the names in the documentation.
import { linkIn } from "./files.js";
import { first, unreadable } from "./steps.js";

/** What an app can offer. `usd` is one image of about 1K, `perInput` each input image on top. */
export const IMAGE_MODELS = {
  "seedream-5.5": { label: "Seedream 5.5", usd: 0.02, perInput: 0.008 },
  "nano-banana-2.1": { label: "Nano Banana 2.1", usd: 0.035, perInput: 0.001 },
};
export const CUTOUT_USD = 0.048;

const RATIOS = ["1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"];
const ratioOf = (w, h) => {
  const off = (r) => { const [a, b] = r.split(":"); return Math.abs(Math.log(a / b / (w / h))); };
  return RATIOS.reduce((best, r) => (off(r) < off(best) ? r : best));
};
/** The same shape within Seedream's lowest price: 921,600 to 2,601,123 pixels. */
export function seedreamSize(w, h) {
  const px = w * h, s = px < 925_000 ? Math.sqrt(925_000 / px) : px > 2_600_000 ? Math.sqrt(2_595_000 / px) : 1;
  return `${Math.round(w * s)}x${Math.round(h * s)}`;
}

const link = (o) => ({ url: linkIn(o) || unreadable(o, "an image link") });

/**
 * One image from a prompt and up to 10 input images → { url }. The other model is the backup. Seedream keeps the exact
 * shape; Nano Banana takes the nearest of its own, about 1K.
 */
export function image({ model = "seedream-5.5", prompt, images = [], width = 1080, height = 1080 }) {
  const n = images.length;
  const make = {
    "seedream-5.5": {
      provider: "bytedance", endpoint: "/v1/image/seedream-5.5",
      body: { prompt, size: seedreamSize(width, height), output_format: "png", background: "opaque", ...(n && { image: images }) },
      maxCost: 0.023 + 0.0092 * n, timeout: 300, pick: link,
    },
    "nano-banana-2.1": {
      provider: "gemini", endpoint: n ? "/v1/image/nano-banana-2.1-edit" : "/v1/image/nano-banana-2.1",
      body: { prompt, image_size: "1K", aspect_ratio: ratioOf(width, height), ...(n && { images }) },
      maxCost: 0.065 + 0.002 * n, timeout: 300, pick: link,
    },
  };
  if (!make[model]) throw new Error(`no such image model: ${model}`);
  return [make[model], ...Object.keys(make).filter((m) => m !== model).map((m) => make[m])];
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
