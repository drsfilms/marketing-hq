// Ad → editable layers.
//   generate: brief + reference images → a model plans copy + layout + a text-free scene → an image model makes it
//   split:    a finished flat ad → a model reads every text block → an image model removes the text
// then both: the product is cut out of the picture and its place painted in → doc = background image + product image
// (lib/mask.mjs) + live text layers.
import sharp from "sharp";
import { randomUUID } from "node:crypto";
import { AD_LIMIT, askJson, Budget, cutSubject, DEFAULT_MODEL, IMAGE_MODELS, makeImage, PLANNER, READER } from "./tools.mjs";
import { q } from "./db.mjs";
import * as store from "./storage.mjs";
import { heroCutout, placed } from "./mask.mjs";

export const FONTS = ["Montserrat", "Anton", "Bebas Neue", "Oswald", "Inter", "Poppins", "Archivo Black", "Playfair Display", "DM Serif Display", "Caveat"];
export const SIZES = { "1:1": [1080, 1080], "4:5": [1080, 1350], "9:16": [1080, 1920] };

// The canvas for a split ad: a preset when the ad is within 3% of one, else the ad's own shape at 1080 wide
// (a 16:9 or 1.91:1 ad keeps its sides instead of being cropped into a square).
export function canvasFor(w, h) {
  const a = nearestAspect(w, h);
  const [W, H] = SIZES[a];
  if (Math.abs(Math.log((W / H) / (w / h))) < 0.03) return { aspect: a, size: [W, H] };
  return { aspect: "custom", size: [1080, Math.round(1080 * h / w)] };
}

export function nearestAspect(w, h) {
  const r = w / h; let best = "1:1", d = 9;
  for (const k of Object.keys(SIZES)) { const v = SIZES[k][0] / SIZES[k][1]; if (Math.abs(Math.log(v / r)) < d) { d = Math.abs(Math.log(v / r)); best = k; } }
  return best;
}

// ---------- small helpers ----------
const uid = () => randomUUID().slice(0, 8);
async function dataUrl(buf, max = 900) {
  const jpg = await sharp(buf).rotate().resize(max, max, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality: 85 }).toBuffer();
  return "data:image/jpeg;base64," + jpg.toString("base64");
}

// ---------- prompts ----------
const BLOCK_SPEC = `Each text block: {"name":"Headline","kind":"stack|row|button","box":[ymin,xmin,ymax,xmax] (0-1000 of the whole canvas),"font":"one of ${FONTS.join(", ")}","weight":400-900,"align":"center|left|right","items":[...]}.
stack = lines stacked vertically, one item per line. row = side-by-side columns with thin dividers, one item per column, \\n between the lines inside a column. button = one item drawn on a filled rounded box (give its "bg").
Item: {"text":"...","size":font size in px on a canvas 1000 px wide,"color":"#hex","bg":"#hex or null","hl":"#hex or null"}. When only part of a line sits on a colored highlight box, wrap that part in [square brackets] and give the box color as "hl".`;

function planPrompt(brief, aspect) {
  const [W, H] = SIZES[aspect];
  return `You are a senior performance-marketing designer. Plan one static paid-social ad (Meta / Instagram) as layers.
Brief: ${brief || "(none — infer from the reference images)"}
Canvas: ${aspect} (${W}x${H}). The reference images (if any) show the product, logo or brand look: keep the real product's shape, color and details.

The ad is built from: (1) a photographic scene with the product as the hero and NO text at all, made by an image model from your "scene" prompt; (2) live text layers you write, placed on calm areas of that scene.
Rules for good direct-response statics: one big benefit-led headline (2-3 short lines, ALL CAPS works, put the 1-2 punchiest words in [brackets] on an accent-colored highlight box), then either a row of 3 short proof points/benefits (2-3 short lines each) or a short CTA button, sometimes both. Short words. No emojis. Text must stay readable: light text on dark areas or dark text on light areas.
Composition: reserve the text zones in the scene prompt (e.g. "keep the top 32% as calm dark empty backdrop") and keep the product clear of those zones, large, centered in its own zone, fully in frame, not cropped. Say in the scene prompt exactly which vertical band (in % from the top) the product must stay inside, and make the text boxes avoid that band. Every box must sit fully inside the canvas with a 3% margin and be as tall as its text.

Return JSON only:
{"title":"short ad name","product":"short name of the hero product, as it would be named in an edit instruction (e.g. 'the orange metal wallet')","scene":"the image-model prompt: product + set + lighting + camera + mood + where the empty text zones are; end with: No text, letters, numbers, logos, watermarks or UI anywhere.","accent":"#hex","blocks":[...]}
${BLOCK_SPEC}`;
}

const READ_PROMPT = `You read a finished static ad image so it can be rebuilt as editable layers.
Return JSON only: {"title":"short ad name","product":"short name of the main product / hero object, as it would be named in an edit instruction (e.g. 'the orange metal wallet'), or null when there is none","blocks":[...]} where each block is one group of text that belongs together (a headline, a benefit row, a CTA button, a badge, a price). Do not include text printed on the product itself.
${BLOCK_SPEC} Keep the exact text and case. Font size = the real size in the image, scaled to 1000 px width.`;

const NO_TEXT = "Remove every piece of text from this ad: headlines, captions, prices, badges, buttons and their boxes, highlight boxes and divider lines. Keep everything else exactly the same: the product (including any logo printed on the product itself), background, props, lighting, colors, framing and size. Fill the removed areas with the matching background.";
const withoutProduct = (product) => `Remove ${product} completely. Keep everything else exactly the same: same background, same props and plants, same lighting, same framing and camera. Fill the area where it was with the matching background and floor, with no shadow or trace left.`;

// ---------- the jobs ----------
// `save(patch)` writes columns of the ad's row. What was paid for is stored at once: the plan before the scene is asked
// for, and every finished image in `steps`. So a restarted ad and a Retry go on where the last one stopped. A Retry
// counts up `tries`, which gives the failed step a fresh key; without that it would replay the failure.
// Returns { doc, plan, original_key, title, aspect }. `budget` holds what this run spent.
export async function runAd(ad, save, budget = new Budget(AD_LIMIT)) {
  const spent = () => ({ usd: (ad.usd || 0) + budget.usd });
  const steps = { ...ad.steps };
  const shared = [];
  const link = (key) => { shared.push(key); return store.share(key); };
  const step = async (name, stage, make) => {
    if (steps[name]) return steps[name];
    await save({ stage, ...spent() });
    steps[name] = await make({ key: `ad${ad.id}-${name}-${ad.tries || 0}`, budget });
    await save({ steps, ...spent() });
    return steps[name];
  };
  const keep = async (name, buf) => store.put(`ads/${ad.id}/${name}-${uid()}.png`, await sharp(buf).png().toBuffer());
  const model = IMAGE_MODELS[ad.model] ? ad.model : DEFAULT_MODEL;
  const split = ad.mode === "split";
  const refs = split ? [ad.source_key] : (Array.isArray(ad.refs) ? ad.refs : []).slice(0, 6);
  const read = async (key) => (await store.get(key)) || Promise.reject(new Error(`The image ${key} is gone`));

  // 1. what the ad says and where
  let plan = ad.plan;
  if (!(split ? Array.isArray(plan?.blocks) : plan?.scene)) {
    await save({ stage: split ? "Reading the text in your ad" : "Planning copy and layout", ...spent() });
    const images = [];
    for (const key of refs) images.push({ type: "image_url", image_url: { url: await dataUrl(await read(key), split ? 1200 : 900) } });
    plan = await askJson([{ type: "text", text: split ? READ_PROMPT : planPrompt(ad.prompt, ad.aspect) }, ...images], { ...(split ? { model: READER } : { model: PLANNER, pick: (d) => d.blocks.map((b) => b.items.map((i) => i.text)) }), budget });
    if (!plan || typeof plan !== "object") throw new Error("The plan of the ad could not be read");
    if (!Array.isArray(plan.blocks)) plan.blocks = [];
    if (!split && !plan.scene) throw new Error("The planner returned no scene prompt");
    await save({ plan, ...(plan.title && { title: String(plan.title) }), ...spent() });
  }

  // 2. the picture without any text
  let srcSize = null, width, height;
  if (split) {
    const meta = await sharp(await read(ad.source_key)).metadata();
    srcSize = [width, height] = [meta.width, meta.height];
  } else [width, height] = SIZES[ad.aspect];
  const scene = await step("scene", split ? "Removing the text" : "Generating the scene", async (o) => {
    const images = [];
    for (const key of refs) images.push(await link(key));
    const buf = await makeImage({ model, prompt: split ? NO_TEXT : plan.scene, images, width, height, keepShape: split }, o);
    return { key: await keep("scene", buf) };
  });
  const sceneBuf = await read(scene.key);
  const sm = await sharp(sceneBuf).metadata();

  // 3. the product on its own, and the background without it
  const product = plan.product || "the main product";
  let hero = null, plateBuf = null, why = "";
  if (plan.product !== null) {
    try {
      const cut = await step("cut", "Splitting into layers", async (o) => {
        const r = await cutSubject({ image: await link(scene.key), subject: product, width: sm.width, height: sm.height }, o);
        return { key: await keep("cut", r.cut), box: r.box || null, base: r.base ? await keep("plate", r.base) : null };
      });
      // The backup for the cutout gives no background, so an image model removes the product from the scene.
      const plate = cut.base ? { key: cut.base } : await step("plate", "Cleaning the background", async (o) => {
        const buf = await makeImage({ model, prompt: withoutProduct(product), images: [await link(scene.key)], width: sm.width, height: sm.height, keepShape: true }, o);
        return { key: await keep("plate", buf) };
      });
      plateBuf = await sharp(await read(plate.key)).resize(sm.width, sm.height, { fit: "fill" }).png().toBuffer();
      const alpha = await read(cut.key);
      // A layer made for the product is trusted. A plain cutout also holds props: then only what the clean background
      // lacks is the product.
      hero = cut.base ? await heroCutout(sceneBuf, null, await placed(alpha, cut.box, sm.width, sm.height)) : await heroCutout(sceneBuf, plateBuf, alpha);
      if (!hero) why = "The product could not be separated from the background, so it is part of the background layer.";
      else if (hero.coverage > 0.75) { hero = null; why = "The cutout covers almost the whole picture, so the product is not a separate layer."; }
    } catch (e) {
      console.warn("ad", ad.id, "layers:", e.message);
      hero = null;
      why = e.code === "BUDGET" ? "The spending limit of this ad was reached before the product was cut out, so it is part of the background layer."
        : "The product cutout failed, so the product is not a separate layer.";
    }
  }
  if (why) plan.split_warning = why; else delete plan.split_warning;

  let bgKey = scene.key, heroKey = null;
  if (hero) {
    bgKey = await keep("background", plateBuf);
    heroKey = await keep("product", hero.png);
  }
  await release(shared, ad.id);

  const canvas = split ? canvasFor(...srcSize) : { aspect: ad.aspect, size: SIZES[ad.aspect] };
  const aspect = canvas.aspect;
  const doc = buildDoc({ aspect, size: canvas.size, scene: { w: sm.width, h: sm.height }, bgKey, heroKey, hero, blocks: plan.blocks || [], accent: plan.accent || firstHl(plan.blocks), productName: plan.product });
  return { doc, plan, original_key: split ? ad.source_key : scene.key, title: plan.title, aspect };
}

// Ends the outside links to these images, unless an ad that still waits or runs uses the same reference image.
export async function release(keys, adId = 0) {
  for (const key of new Set(keys.filter(Boolean))) {
    try {
      const used = await q("SELECT 1 FROM ads WHERE id<>$1 AND status IN ('queued','running') AND (source_key=$2 OR refs @> $3::jsonb) LIMIT 1", [adId, key, JSON.stringify([key])]);
      if (!used.length) await store.unshare(key);
    } catch (e) { console.warn("release", key, e.message); }
  }
}

// ---------- doc ----------
// Doc units: canvas pixels (width 1080). Image layers: x, y = top-left, w, h. Text layers: x, y = centre,
// width = wrap/column width; "fit" asks the editor to scale the block to the box the model saw once fonts load.
export function buildDoc({ aspect, size, scene, bgKey, heroKey, hero, blocks, accent, productName }) {
  const [W, H] = size || SIZES[aspect] || SIZES["1:1"];
  const layers = [];
  layers.push({ id: uid(), name: "Background", type: "image", key: bgKey, cover: true, x: 0, y: 0, w: W, h: H, rot: 0, opacity: 1, scale: 1 });
  if (heroKey && hero) {
    // the scene is drawn "cover" into the canvas: same mapping for the product
    const s = Math.max(W / scene.w, H / scene.h), ox = (W - scene.w * s) / 2, oy = (H - scene.h * s) / 2;
    layers.push({ id: uid(), name: productName ? cap(productName.replace(/^the\s+/i, "")) : "Product", type: "image", key: heroKey,
      x: Math.round(ox + hero.box.x * s), y: Math.round(oy + hero.box.y * s), w: Math.round(hero.box.w * s), h: Math.round(hero.box.h * s), rot: 0, opacity: 1, scale: 1 });
  }
  for (const b of blocks || []) {
    const box = Array.isArray(b.box) && b.box.length === 4 ? b.box.map(Number) : [400, 100, 600, 900];
    let [y0, x0, y1, x1] = box;
    if (y1 < y0) [y0, y1] = [y1, y0];
    if (x1 < x0) [x0, x1] = [x1, x0];
    // a box with no height (or one hanging off the canvas) is moved fully inside, about as tall as its text
    const textH = (b.items || []).reduce((a, it) => a + Number(it.size || 40) * 1.4 * (String(it.text || "").split("\n").length), 0) * (W / H);
    if (y1 - y0 < Math.min(textH, 400) * 0.5) { const cy = (y0 + y1) / 2, hh = Math.min(textH, 400) / 2; y0 = cy - hh; y1 = cy + hh; }
    const shift = (a, b2) => (a < 15 ? 15 - a : b2 > 985 ? 985 - b2 : 0);
    const dy = shift(y0, y1); y0 += dy; y1 += dy;
    const dx = shift(x0, x1); x0 += dx; x1 += dx;
    [y0, x0, y1, x1] = [y0, x0, y1, x1].map((v) => Math.max(0, Math.min(1000, v)));
    const items = (b.items || []).filter((it) => it && String(it.text || "").trim()).map((it) => ({
      text: String(it.text), size: Math.max(8, Math.round(Number(it.size || 40) * W / 1000)),
      color: hex(it.color, "#ffffff"), bg: hex(it.bg, null), hl: hex(it.hl, null) || (String(it.text).includes("[") ? hex(accent, "#e8542a") : null),
    }));
    if (!items.length) continue;
    const kind = ["stack", "row", "button"].includes(b.kind) ? b.kind : "stack";
    if (kind === "button" && !items[0].bg) items[0].bg = hex(accent, "#e8542a");
    layers.push({ id: uid(), name: b.name || "Text", type: "text", kind, font: FONTS.includes(b.font) ? b.font : "Montserrat",
      weight: clampN(b.weight, 400, 900, 700), align: ["left", "right", "center"].includes(b.align) ? b.align : "center",
      x: Math.round((x0 + x1) / 2 / 1000 * W), y: Math.round((y0 + y1) / 2 / 1000 * H),
      width: Math.round(Math.max(80, (x1 - x0) / 1000 * W)), items, divider: hex(accent, "#e8542a"),
      rot: 0, opacity: 1, scale: 1, fit: { w: Math.round((x1 - x0) / 1000 * W), h: Math.round((y1 - y0) / 1000 * H) } });
  }
  return { v: 1, w: W, h: H, aspect, bg: "#111111", layers };
}

const firstHl = (blocks) => { for (const b of blocks || []) for (const it of b.items || []) if (hex(it.hl, null)) return hex(it.hl, null); return null; };
const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
const clampN = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n / 100) * 100)) : d; };
function hex(v, d) {
  const s = String(v || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) return ("#" + [...s.slice(1)].map((c) => c + c).join("")).toLowerCase();
  return d;
}

// ---------- small AI helpers for the editor ----------
export async function rewriteCopy(layer, brief) {
  const items = (layer.items || []).map((it) => it.text);
  const budget = new Budget(0.1);
  const data = await askJson(`Rewrite the copy of one text layer in a paid-social static ad. Layer "${layer.name}" (${layer.kind}). Current lines:\n${JSON.stringify(items)}\nAd brief: ${brief || "(none)"}\nGive 4 alternatives that keep the same number of items, a similar length per item and the same style (case, [bracket] highlights, \\n line breaks inside an item). Make them punchier and more specific; vary the angle (benefit, outcome, objection, urgency). Return JSON only: {"options":[["item 1","item 2",...], ...]}`, { pick: (d) => d.options, maxTokens: 4000, budget });
  const options = (data.options || []).filter((o) => Array.isArray(o) && o.length === items.length).map((o) => o.map(String));
  return { options, usd: budget.usd };
}

export async function removeBackground(key) {
  const budget = new Budget(0.2);
  const src = await store.get(key);
  if (!src) throw Object.assign(new Error("no such image"), { code: 404 });
  const { width, height } = await sharp(src).metadata();
  const r = await cutSubject({ image: await store.share(key), width, height }, { budget });
  await release([key]);
  // the alpha of the cutout on the original pixels, so nothing is redrawn; then the empty border goes
  const cut = await heroCutout(src, null, await placed(r.cut, r.box, width, height), { all: true });
  if (!cut) throw new Error("No subject was found in this image");
  const out = await store.put(key.replace(/(\.[a-z]+)?$/i, "") + `-cut-${uid()}.png`, cut.png);
  return { key: out, w: cut.box.w, h: cut.box.h, usd: budget.usd };
}
