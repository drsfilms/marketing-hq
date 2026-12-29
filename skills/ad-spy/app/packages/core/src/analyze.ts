// @ts-nocheck
// A model watches each video (Gemini) or looks at each image (Claude Haiku), reads the copy, and returns one JSON
// catalog entry. Results land in typed columns so they can be queried with plain SQL.
import { q, one, pool } from "./db/sql";
import { get, shrink } from "./storage";
import { adBudget, lanes, look, spending } from "./tools";

export const HOOK_TYPES = ["question", "bold claim", "problem callout", "statistic", "testimonial", "demo", "curiosity", "offer", "pattern interrupt", "social proof", "other"];
export const STYLES = ["ugc talking head", "founder to camera", "testimonial", "product demo", "screen recording", "motion graphics", "animation", "static product", "lifestyle photo", "meme", "text graphic", "comparison", "before after", "podcast clip", "carousel", "other"];

const PROMPT = `You are cataloging a competitor's ad for a marketing team's ad library.
Watch the video (with sound) and/or look at every image, and read the ad copy below.
Return ONE JSON object, no prose, with exactly these keys:
{
  "transcript": "every spoken word, verbatim. Empty string if no speech",
  "on_screen_text": "text that appears on screen or in the image, in order",
  "visual_description": "what is shown, scene by scene for video (short lines with rough timestamps), or a description of the image(s)",
  "summary": "one sentence: what this ad says and to whom",
  "hook": "the exact first line spoken or shown, or what grabs attention in the first 3 seconds",
  "hook_type": one of ${JSON.stringify(HOOK_TYPES)},
  "angle": "the core marketing angle in a few words (e.g. 'save time vs hiring an agency')",
  "offer": "the concrete offer (free trial, % off, free shipping, demo, lead magnet) or null",
  "cta": "the call to action",
  "creative_style": one of ${JSON.stringify(STYLES)},
  "target_audience": "who the ad is for",
  "emotions": ["2-4 emotions it plays on"],
  "pain_points": ["problems it names or implies"],
  "benefits": ["benefits it promises"],
  "people_on_screen": number,
  "speaker": "who talks or appears (e.g. 'woman, 30s, kitchen, selfie camera') or null",
  "product_shown": true | false,
  "duration_seconds": number or null,
  "language": "ISO language name, e.g. English",
  "tags": ["6-12 short lowercase tags for search: themes, product, format, tone"]
}`;

const toText = (a) => [
  `Platform: ${a.platform}  Format: ${a.format}`,
  a.headline && `Headline: ${a.headline}`,
  a.body && `Body copy: ${a.body}`,
  a.cta && `Button: ${a.cta}`,
  a.link_url && `Link: ${a.link_url}`,
].filter(Boolean).join("\n");

const VIDEO_MAX = 14 * 1024 * 1024;

async function mediaOf(ad, { noYoutube = false } = {}) {
  const videos = []; const images = [];
  if (ad.youtube_url && !noYoutube) videos.push({ youtube: ad.youtube_url });
  for (const m of ad.media || []) {
    if (m.kind === "video" && videos.length < 1) {
      const data = await get(m.sd || m.key).catch(() => null);
      if (data && data.length <= VIDEO_MAX) { videos.push({ data, type: m.type || "video/mp4" }); continue; }
      const poster = m.poster && await get(m.poster).catch(() => null);
      if (poster) images.push({ data: poster, type: "image/jpeg" });
    } else if (m.kind === "image" && images.length < 6 && !(m.youtube && videos.length)) { // YouTube thumbnail only when the video was not sent
      let data = await get(m.key).catch(() => null); let type = m.type || "image/jpeg";
      // Models refuse pictures over about 4 MB.
      if (data && data.length > 3.5e6) { data = await shrink(data, 1600); type = "image/jpeg"; }
      if (data) images.push({ data, type });
    }
  }
  return { videos, images };
}

const arr = (v) => (Array.isArray(v) ? v.map(String).filter(Boolean).slice(0, 20) : v ? [String(v)] : []);
const str = (v) => (v == null || v === "" ? null : typeof v === "string" ? v : JSON.stringify(v));
const pick = (v, list) => { const s = String(v || "").toLowerCase().trim(); return list.includes(s) ? s : s ? "other" : null; };

export async function analyzeAd(ad, { budget = adBudget() } = {}) {
  const ask = ({ videos, images }) => look({ videos, images, budget,
    prompt: `${PROMPT}\n\nAd copy:\n${toText(ad)}${videos.length || images.length ? "" : "\n(No media could be loaded; use the copy only.)"}` });
  const r = await ask(await mediaOf(ad));
  // A private or removed YouTube video cannot be watched: look at its thumbnail.
  if (r.note && ad.youtube_url) {
    const media = await mediaOf(ad, { noYoutube: true });
    if (media.videos.length || media.images.length) {
      try { const again = await ask(media); return { j: { ...again.data, analysis_note: r.note }, usd: r.usd + again.usd }; } catch (e) { r.usd += e.usd || 0; }
    }
  }
  return { j: r.note ? { ...r.data, analysis_note: r.note } : r.data, usd: r.usd };
}

export async function saveAnalysis(id, j, usd) {
  await pool.query(
    `UPDATE ads SET analysis_status = 'done', analysis_error = NULL, analysis = $2, transcript = $3, on_screen_text = $4,
       visual_description = $5, summary = $6, hook = $7, hook_type = $8, angle = $9, offer = $10, creative_style = $11,
       target_audience = $12, emotions = $13, pain_points = $14, benefits = $15, tags = $16, language = $17,
       duration_seconds = $18, cta = coalesce(cta, $19), analyzed_at = now(), usd = usd + $20
     WHERE id = $1`,
    [id, JSON.stringify(j), str(j.transcript), str(j.on_screen_text), str(j.visual_description), str(j.summary), str(j.hook),
      pick(j.hook_type, HOOK_TYPES), str(j.angle), j.offer && !/^(none|null|n\/a)$/i.test(j.offer) ? str(j.offer) : null,
      pick(j.creative_style, STYLES), str(j.target_audience), arr(j.emotions), arr(j.pain_points), arr(j.benefits),
      arr(j.tags).map((t) => t.toLowerCase()), str(j.language), Number(j.duration_seconds) || null, str(j.cta), usd]);
}

// Claim queued ads one at a time (safe with several workers) and analyze them.
async function claim() {
  return one(
    `UPDATE ads SET analysis_status = 'running', heartbeat_at = now()
     WHERE id = (SELECT id FROM ads WHERE analysis_status = 'queued'
                 OR (analysis_status = 'running' AND heartbeat_at < now() - interval '10 minutes')
                 ORDER BY first_seen_at DESC, id DESC LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING *`);
}

async function runOne(ad, log) {
  try {
    const { j, usd } = await analyzeAd(ad);
    await saveAnalysis(ad.id, j, usd);
    log(`analyzed ad ${ad.id} (${ad.platform} ${ad.format}) $${usd.toFixed(4)}`);
  } catch (e) {
    await pool.query("UPDATE ads SET analysis_status = 'error', analysis_error = $2, usd = usd + $3 WHERE id = $1", [ad.id, String(e.message || e).slice(0, 500), e.usd || 0]);
    log(`ad ${ad.id} analysis error: ${e.message}`);
  }
}

// Drain the queue with n lanes, until it is empty or the daily limit is reached. Returns how many ads were processed.
export async function drain({ lanes: n = 4, log = () => {}, limit = Infinity } = {}) {
  let done = 0;
  await lanes(Array.from({ length: n }), n, async () => {
    while (done < limit) {
      if ((await spending()).over) return;
      const ad = await claim();
      if (!ad) return;
      done++;
      await runOne(ad, log);
    }
  });
  return done;
}

let busy = false;
export const analyzing = () => busy;

// Background loop in the web service.
export function startAnalysis({ log = console.log, every = 5000 } = {}) {
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await drain({ log }); } catch (e) { log(`worker: ${e.message}`); } finally { busy = false; }
  };
  setInterval(tick, every).unref?.();
  tick();
}

export const requeue = (where = "analysis_status = 'error'", params = []) =>
  q(`UPDATE ads SET analysis_status = 'queued', analysis_error = NULL WHERE ${where} RETURNING id`, params);
