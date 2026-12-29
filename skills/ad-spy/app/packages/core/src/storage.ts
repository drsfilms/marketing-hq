// Ad images and videos are copied into the app's own file storage (R2, or a local folder) at pull time, because
// ad-library CDN links (fbcdn, licdn) expire within days.
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { get, open, put } from "@app/client/files";

export { get, open, put };
export const storageMode = () => (process.env.FILES_URL ? "r2" : "local");

// Browser link: a stable app route. GET /m/<key> streams the file.
export const urlFor = (key: string) => `/m/${key.split("/").map(encodeURIComponent).join("/")}`;

const MAX_BYTES = 60 * 1024 * 1024;
const EXT: Record<string, string> = { "video/mp4": "mp4", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

// Download a remote file and store it. Returns {key, type, bytes, body} or null when the link is dead.
export async function copyUrl(url: string | null | undefined, keyBase: string, { timeoutMs = 120_000 }: { timeoutMs?: number } = {}): Promise<{ key: string; type: string; bytes: number; body: Buffer } | null> {
  if (!url) return null;
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "Mozilla/5.0" } });
  if (!res.ok) return null;
  const type = (res.headers.get("content-type") || "").split(";")[0] || "application/octet-stream";
  if (Number(res.headers.get("content-length") || 0) > MAX_BYTES) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > MAX_BYTES) return null;
  const ext = EXT[type] || (type.startsWith("video/") ? "mp4" : type.startsWith("image/") ? "jpg" : "bin");
  const key = `${keyBase}.${ext}`;
  await put(key, buf, type);
  return { key, type, bytes: buf.length, body: buf };
}

// ───────────── thumbnails ─────────────
// The library grid shows a small JPEG for every creative (images, video posters, or a frame of
// the video), never the original. Made with ffmpeg; without ffmpeg (or on a file it cannot
// read) makeThumb returns null and the grid falls back to the original.
export const THUMB_WIDTH = 480;
let ffmpegFound: Promise<boolean> | null = null;
export function hasFfmpeg(): Promise<boolean> {
  ffmpegFound ??= new Promise((resolve) => {
    const p = spawn("ffmpeg", ["-version"], { stdio: "ignore" });
    p.on("error", () => resolve(false));
    p.on("exit", (code) => resolve(code === 0));
  });
  return ffmpegFound;
}

function run(args: string[], timeoutMs = 90_000): Promise<{ code: number; err: string }> {
  return new Promise((resolve) => {
    const p = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err = (err + d).slice(-20_000); });
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("error", (e) => { clearTimeout(t); resolve({ code: -1, err: e.message }); });
    p.on("exit", (code) => { clearTimeout(t); resolve({ code: code ?? -1, err }); });
  });
}

// Width and height from a JPEG's SOF marker.
export function jpegSize(b: Buffer): { w: number; h: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

// src: the bytes of an image, or of a video (one frame at 0.5 s is taken). Stores <keyBase>-t.jpg.
// Returns {key, w, h} or null.
export async function makeThumb(src: Buffer, keyBase: string, { video = false }: { video?: boolean } = {}): Promise<{ key: string; w: number; h: number } | null> {
  const scale = `scale='min(${THUMB_WIDTH},iw)':-2:flags=lanczos,format=yuvj420p`;
  let [buf] = await convert(src, video ? ["-ss", "0.5"] : [], ["-frames:v", "1", "-vf", scale, "-q:v", "5"]);
  // A clip shorter than 0.5 s: take the first frame.
  if (!buf && video) [buf] = await convert(src, [], ["-frames:v", "1", "-vf", scale, "-q:v", "5"]);
  const size = buf && jpegSize(buf);
  if (!buf || !size) return null;
  const key = `${keyBase}-t.jpg`;
  await put(key, buf, "image/jpeg");
  return { key, ...size };
}

// Frames spread over a video, as JPEGs. An empty list without ffmpeg or for a file it cannot read.
export async function stills(video: Buffer, n = 6): Promise<Buffer[]> {
  let seconds = 0;
  await convert(video, [], ["-frames:v", "1"], (log) => {
    const m = log.match(/Duration: (\d+):(\d+):([\d.]+)/);
    if (m) seconds = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  });
  return seconds ? convert(video, [], ["-vf", `fps=${n / seconds},scale='min(640,iw)':-2`, "-frames:v", String(n), "-q:v", "5"]) : [];
}

// A picture as a JPEG of at most this width, for a page screenshot that is too big to send.
export const shrink = async (image: Buffer, width = 900): Promise<Buffer | null> =>
  (await convert(image, [], ["-frames:v", "1", "-vf", `scale='min(${width},iw)':-2,format=yuvj420p`, "-q:v", "4"]))[0] ?? null;

async function convert(input: Buffer, before: string[], after: string[], onLog?: (log: string) => void): Promise<Buffer[]> {
  if (!(await hasFfmpeg())) return [];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "adspy-"));
  try {
    const file = path.join(dir, `in-${randomUUID()}`);
    await fs.writeFile(file, input);
    const r = await run(["-hide_banner", "-loglevel", onLog ? "info" : "error", "-y", ...before, "-i", file, ...after, "-f", "image2", path.join(dir, "out-%02d.jpg")]);
    onLog?.(r.err);
    if (r.code !== 0) return [];
    const names = (await fs.readdir(dir)).filter((f) => f.startsWith("out-")).sort();
    return await Promise.all(names.map((f) => fs.readFile(path.join(dir, f))));
  } catch {
    return [];
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Width and height of a PNG or JPEG, or null.
export const imageSize = (b: Buffer): { w: number; h: number } | null =>
  b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 ? { w: b.readUInt32BE(16), h: b.readUInt32BE(20) } : jpegSize(b);
