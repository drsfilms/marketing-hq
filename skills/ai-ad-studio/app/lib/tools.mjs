// Every paid call goes through here, on the shared client: images from Monid, copy and layout from AI Gateway.
import { createHash } from "node:crypto";
import { ask, BEST, Budget, runFirst } from "@app/client";
import { download } from "@app/client/files";
import { cutout, CUTOUT_USD, image, IMAGE_MODELS } from "@app/client/images";

export { Budget, CUTOUT_USD, IMAGE_MODELS };
export const PLANNER = BEST;
export const READER = ["google/gemini-3.8-flash", "anthropic/claude-sonnet-5.6"]; // Gemini places text boxes best

/** What one ad may spend: twice the usual price, so that every step can still go to its backup. */
export const AD_LIMIT = 0.4;
/** The usual price of one ad in US dollars: the copy, the scene (or the ad without its text) and the cutout. */
export function estimate(model, { mode = "generate", refs = 0 } = {}) {
  const m = IMAGE_MODELS[model] || IMAGE_MODELS["seedream-5.5"];
  const inputs = mode === "split" ? 1 : refs;
  return Math.round(((mode === "split" ? 0.01 : 0.04) + m.usd + m.perInput * inputs + CUTOUT_USD) * 1000) / 1000;
}

// Ad 1 exists in every install, so a key starts with a short hash of this install's own database (host and name).
const dbId = (() => { try { const u = new URL(process.env.DATABASE_URL); return `${u.hostname}:${u.port}${u.pathname}`; } catch { return "local"; } })();
const SCOPE = createHash("sha1").update(dbId).digest("hex").slice(0, 8);

/** One image → Buffer. `key` replays a finished call after a restart instead of paying again. */
export async function makeImage(options, { key, budget }) {
  const { output } = await runFirst(image(options), { key: `${SCOPE}-${key}`, budget });
  return download(output.url);
}

/** The subject of a picture → { cut: Buffer, box, base: Buffer | undefined } */
export async function cutSubject(options, { key, budget }) {
  const { output } = await runFirst(cutout(options), { ...(key && { key: `${SCOPE}-${key}` }), budget });
  const [cut, base] = await Promise.all([download(output.url), output.base ? download(output.base) : undefined]);
  return { cut, box: output.box, base };
}

/** A prompt in, JSON out. */
export async function askJson(prompt, { model = PLANNER, maxTokens = 8000, budget }) {
  const { data } = await ask({ prompt, model, maxTokens, json: true, budget });
  return data;
}
