// @ts-nocheck
// Browser links and the small JPEGs for the grids. Every file is served by /files/<key>, behind the app's own login,
// and players seek with Range requests. A link carries the clip's attempt, so a new take is never shown from the cache.
import { join } from "node:path";
import { rmSync, mkdirSync } from "node:fs";
import { pool, q } from "./db/sql";
import * as store from "./storage";
import { ffmpeg } from "./media";
import { coreEnv } from "./config";

const WORK = coreEnv().WORK_DIR || "/tmp/ugc-work";

export const link = (key, version) => (key ? `/files/${key.split("/").map(encodeURIComponent).join("/")}${version === undefined ? "" : `?v=${version}`}` : null);

// Avatar row → { img, thumb } links (thumb falls back to the full photo until it exists).
export function avatarLinks(a) {
  const img = link(a.image_key);
  return { img, thumb: link(a.thumb_key) || img };
}

// Video row → { url (play + download), file (download name), poster, avatar_thumb }.
export function videoLinks(v) {
  const k = v.keys || {}, n = v.attempt || 0;
  const name = `${String(v.avatar || "ugc").toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${v.id}.mp4`;
  return { url: link(k.final, n), file: name, poster: link(k.poster, n), avatar_thumb: link(v.avatar_thumb_key || v.avatar_image_key) };
}

// ---------- small JPEGs for the grids ----------
// One frame of a local file → 360 px wide JPEG.
export async function frame(src, out, at = 0) {
  mkdirSync(WORK, { recursive: true });
  await ffmpeg([...(at ? ["-ss", String(at)] : []), "-i", src, "-frames:v", "1", "-vf", "scale=360:-2", "-q:v", "4", out]);
  return out;
}

// The stored file (or `localFile`, when it is still on this disk) → its small JPEG, stored under `key`.
async function small(source, localFile, key, at, heavy) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const src = localFile || join(WORK, `small-${id}.${source.split(".").pop()}`), out = join(WORK, `small-${id}-out.jpg`);
  try {
    if (!localFile) await store.getFile(source, src);
    await heavy(() => frame(src, out, at));
    return await store.putFile(key, out);
  } finally {
    rmSync(out, { force: true });
    if (!localFile) rmSync(src, { force: true });
  }
}

// Avatar thumb: 360 px JPEG next to the photo.
export async function makeThumb(avatarId, imageKey, heavy, localFile = null) {
  const key = await small(imageKey, localFile, imageKey.replace(/\.(jpe?g|png)$/i, "") + "-thumb.jpg", 0, heavy);
  await pool.query("UPDATE avatars SET thumb_key = $2 WHERE id = $1", [avatarId, key]);
  return key;
}

// Video poster: frame at 0.5 s of the final.
export async function makePoster(videoId, finalKey, heavy, localFile = null) {
  const key = await small(finalKey, localFile, `videos/${videoId}/poster.jpg`, 0.5, heavy);
  await pool.query("UPDATE videos SET keys = keys || jsonb_build_object('poster', $2::text) WHERE id = $1", [videoId, key]);
  return key;
}

// Boot: make the thumbs + posters that are missing (older rows), one at a time, never failing the server.
export async function backfill(heavy) {
  for (const a of await q("SELECT id, image_key FROM avatars WHERE thumb_key IS NULL ORDER BY id"))
    await makeThumb(a.id, a.image_key, heavy).catch((e) => console.error(`thumb a${a.id}:`, e.message));
  for (const v of await q(`SELECT id, keys->>'final' AS final FROM videos WHERE keys ? 'final' AND NOT keys ? 'poster' ORDER BY id DESC`))
    await makePoster(v.id, v.final, heavy).catch((e) => console.error(`poster v${v.id}:`, e.message));
}
