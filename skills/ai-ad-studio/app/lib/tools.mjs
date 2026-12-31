// Every paid call goes through here, on the shared client: images from Venice or Monid, copy and layout from AI Gateway.
import { createHash } from "node:crypto";
import { ask, BEST, Budget, runFirst } from "@app/client";
import { download } from "@app/client/files";
import { askCopy, WRITER } from "@app/client/writing";
import { cutout, CUTOUT_USD, imageModels, imageUsd, makeImage as make } from "@app/client/images";

export { Budget, CUTOUT_USD };
/** The image models to choose from: the draft model first, then the final one (shared/models.json). */
export const IMAGE_MODELS = imageModels(["ad.draft", "ad.final"]);
export const DEFAULT_MODEL = Object.keys(IMAGE_MODELS)[0];
export const PLANNER = BEST;
export const READER = ["google/gemini-3.8-flash", "anthropic/claude-sonnet-5.6"]; // Gemini places text boxes best

/** What one ad may spend. It covers the dearest model and still leaves room for a backup. */
export const AD_LIMIT = 0.5;
/** The usual price of one ad in US dollars: the copy, the scene (or the ad without its text) and the cutout. */
export async function estimate(model, { mode = "generate", refs = 0 } = {}) {
  const id = IMAGE_MODELS[model] ? model : DEFAULT_MODEL;
  const usd = await imageUsd({ step: IMAGE_MODELS[id].step, model: id, inputs: mode === "split" ? 1 : refs });
  return Math.round(((mode === "split" ? 0.01 : 0.04) + usd + CUTOUT_USD) * 1000) / 1000;
}

// Ad 1 exists in every install, so a key starts with a short hash of this install's own database (host and name).
const dbId = (() => { try { const u = new URL(process.env.DATABASE_URL); return `${u.hostname}:${u.port}${u.pathname}`; } catch { return "local"; } })();
const SCOPE = createHash("sha1").update(dbId).digest("hex").slice(0, 8);

/** One image → Buffer. On Monid `key` replays a finished call after a restart instead of paying again. */
export async function makeImage({ model, ...options }, { key, budget }) {
  return (await make({ ...options, model, step: IMAGE_MODELS[model]?.step }, { key: `${SCOPE}-${key}`, budget })).data;
}

/** The subject of a picture → { cut: Buffer, box, base: Buffer | undefined } */
export async function cutSubject(options, { key, budget }) {
  const { output } = await runFirst(cutout(options), { ...(key && { key: `${SCOPE}-${key}` }), budget });
  const [cut, base] = await Promise.all([download(output.url), output.base ? download(output.base) : undefined]);
  return { cut, box: output.box, base };
}

/** A prompt in, JSON out. `pick` names the texts in it that people will read: see client/writing.js. */
export async function askJson(prompt, { pick, model = pick ? WRITER : PLANNER, maxTokens = 8000, budget }) {
  const { data } = await (pick ? askCopy : ask)({ ...(pick && { kind: "ad", pick }), prompt, model, maxTokens, json: true, budget });
  return data;
}
