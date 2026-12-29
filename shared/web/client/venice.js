// The request to Venice that images.js and video.js share. Venice has no idempotency key.
import { CallError } from "./index.js";

export const VENICE = "https://api.venice.ai/api/v1";

/** One request → { type, headers, data: Buffer }. No key or no credits is "PROVIDER_OUT", a refusal is "REFUSED". */
export async function venice(path, body, { timeout = 60 } = {}) {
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
  if (r.ok) return { type: r.headers.get("content-type") || "", headers: r.headers, data };
  let d;
  try { d = JSON.parse(data); } catch { d = {}; }
  const why = `${d.code || ""} ${typeof d.error === "string" ? d.error : JSON.stringify(d.error || "")}`.trim().slice(0, 300);
  if (r.status === 402 || (r.status === 401 && d.code !== "PRO_ONLY_MODEL")) {
    throw new CallError(`Venice is passed over: ${r.status === 402 && !("x402Version" in d) ? "out of credits" : "no valid key"}`, { code: "PROVIDER_OUT" });
  }
  throw Object.assign(
    new CallError(`Venice ${r.status}: ${why}`, r.status === 422 ? { code: "REFUSED", fatal: true } : { retry: r.status === 429 || r.status >= 500 }),
    { refunded: "credits_refunded" in d },
  );
}
