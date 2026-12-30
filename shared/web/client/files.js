// Files an app keeps (images, videos). On Cloudflare they are in the app's own R2 bucket, which the shared Worker
// puts behind FILES_URL (`"files": true` in app.json). Anywhere else they are in FILES_DIR, ./.data/files by default.
//
//   await put("uploads/a.jpg", buffer);  const buffer = await get("uploads/a.jpg");
//   const url = await share("uploads/a.jpg");   // a link other tools can fetch
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CallError, run, timing } from "./index.js";

const TYPES = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", avif: "image/avif", svg: "image/svg+xml",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav",
  json: "application/json", csv: "text/csv", txt: "text/plain", md: "text/markdown", pdf: "application/pdf",
};
export const typeOf = (key) => TYPES[String(key).split(".").pop().toLowerCase()] || "application/octet-stream";

const DAY = 86_400_000;
const check = (key) => {
  if (!/^\w[\w./-]*$/.test(key) || key.split("/").some((p) => p === ".." || p === "." || !p)) throw new Error(`not a file key: ${key}`);
  return key;
};
const local = (key) => resolve(process.env.FILES_DIR || "./.data/files", check(key));

async function remote(method, key, { body, headers, query = "" } = {}) {
  for (let n = 0; ; n++) {
    let r, why;
    try {
      r = await fetch(`${process.env.FILES_URL}/${check(key)}${query}`, { method, body, headers, signal: AbortSignal.timeout(300_000) });
      if (r.ok || r.status === 404 || r.status === 416) return r;
      why = `${r.status} ${(await r.text()).slice(0, 200)}`;
    } catch (e) { why = e.cause?.code || e.message; }
    if (n >= 3) throw new Error(`file ${key}: ${method} failed: ${why}`);
    await new Promise((done) => setTimeout(done, 1000 * 2 ** n * (timing.second / 1000)));
  }
}

/** Store a Buffer. Returns the key. */
export async function put(key, data, type = typeOf(key)) {
  if (process.env.FILES_URL) {
    await remote("PUT", key, { body: data, headers: { "content-type": type } });
    return key;
  }
  const path = local(key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.part`, data); // a broken write never looks finished
  await rename(`${path}.part`, path);
  return key;
}

/** The whole file as a Buffer, or null. */
export async function get(key) {
  if (process.env.FILES_URL) {
    const r = await remote("GET", key);
    if (r.status === 404) return null;
    return Buffer.from(await r.arrayBuffer());
  }
  return readFile(local(key)).catch((e) => { if (e.code === "ENOENT") return null; throw e; });
}

/**
 * The file as a web Response for a media route, with its type and length, or null when there is none. `range` is the
 * request's Range header, which players use to seek.
 */
export async function open(key, { range } = {}) {
  if (process.env.FILES_URL) {
    const r = await remote("GET", key, { headers: range ? { range } : {} });
    return r.status === 404 ? null : r;
  }
  const path = local(key);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return null;
  const headers = { "content-type": typeOf(key), "accept-ranges": "bytes" };
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(range || "") || [];
  if (!from && !to) return new Response(Readable.toWeb(createReadStream(path)), { headers: { ...headers, "content-length": String(info.size) } });
  const start = from ? Number(from) : Math.max(0, info.size - Number(to));
  const end = from && to ? Math.min(Number(to), info.size - 1) : info.size - 1;
  if (start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${info.size}` } });
  return new Response(Readable.toWeb(createReadStream(path, { start, end })), {
    status: 206, headers: { ...headers, "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${info.size}` },
  });
}

export async function remove(key) {
  if (process.env.FILES_URL) await remote("DELETE", key);
  else await rm(local(key), { force: true });
}

// --- large files, in parts ---
// A request through Cloudflare carries at most 100 MB, so a browser sends a video in pieces of PART bytes (the last one
// may be smaller). The app keeps what `putPart` returns, for example in its database: that list finishes the file, and
// says what is left to send after a lost connection.
export const PART = 16 * 1024 * 1024;
const partsDir = (id) => {
  if (!/^[\w-]+$/.test(id)) throw new Error(`not an upload: ${id}`);
  return resolve(process.env.FILES_DIR || "./.data/files", ".parts", id);
};

/** Start a file that arrives in parts → its upload id. */
export async function startParts(key, type = typeOf(key)) {
  if (process.env.FILES_URL) return (await (await remote("POST", key, { query: "?uploads", headers: { "content-type": type } })).json()).uploadId;
  check(key);
  const id = randomUUID();
  await mkdir(partsDir(id), { recursive: true });
  return id;
}

/** Store part `n` (from 1) → { part, etag, size }. Sending it again replaces it. */
export async function putPart(key, id, n, data) {
  if (!Number.isInteger(n) || n < 1 || n > 10_000) throw new Error(`not a part number: ${n}`);
  if (process.env.FILES_URL) {
    const r = await remote("PUT", key, { query: `?uploadId=${encodeURIComponent(id)}&part=${n}`, body: data });
    return { part: n, etag: (await r.json()).etag, size: data.length };
  }
  await writeFile(resolve(partsDir(id), String(n)), data);
  return { part: n, etag: String(n), size: data.length };
}

/** Join the parts. `parts` is the list of what `putPart` returned, one for each part. */
export async function joinParts(key, id, parts) {
  const list = [...parts].sort((a, b) => a.part - b.part);
  if (!list.length || list.some((p, i) => p.part !== i + 1)) throw new Error("the upload is not complete: a part is missing");
  if (process.env.FILES_URL) {
    await remote("POST", key, { query: `?uploadId=${encodeURIComponent(id)}`, headers: { "content-type": "application/json" }, body: JSON.stringify(list.map((p) => ({ partNumber: p.part, etag: p.etag }))) });
    return key;
  }
  const path = local(key);
  await mkdir(dirname(path), { recursive: true });
  await rm(`${path}.part`, { force: true });
  for (const p of list) await pipeline(createReadStream(resolve(partsDir(id), String(p.part))), createWriteStream(`${path}.part`, { flags: "a" }));
  await rename(`${path}.part`, path);
  await dropParts(key, id);
  return key;
}

/** Forget an upload that will not be finished. */
export async function dropParts(key, id) {
  if (process.env.FILES_URL) await remote("DELETE", key, { query: `?uploadId=${encodeURIComponent(id)}` });
  else await rm(partsDir(id), { recursive: true, force: true });
}

const record = (key) => `shared/${key}.json`;

/**
 * A signed https link to a stored file, for tools that fetch their input themselves. Free: the file is copied to the
 * Monid workspace's file space (1 GB), so call `unshare` when the job is done. The link lives 7 days, and the same one
 * is returned until its last day, so a restarted job asks exactly the same question and does not pay twice.
 */
export async function share(key) {
  const known = await get(record(key));
  const old = known && JSON.parse(known.toString("utf8"));
  if (old && old.until - Date.now() > DAY) return old.url;
  const free = (endpoint, body) => run("sfs", endpoint, { body, maxCost: 0, attempts: 3, timeout: 120 });
  let path = old?.path;
  if (!path) {
    const data = await get(key);
    if (!data) throw new Error(`no such file: ${key}`);
    path = `web-apps/${randomUUID()}.${key.split(".").pop()}`;
    const { output } = await free("/put", { path, sizeBytes: data.length, ttl: "1h" });
    const r = await fetch(output.uploadUrl, { method: "PUT", body: data, headers: { "content-type": typeOf(key) }, signal: AbortSignal.timeout(300_000) });
    if (!r.ok) throw new CallError(`sharing ${key} failed: ${r.status}`, { retry: true });
  }
  const { output } = await free("/cat", { path, ttl: "7d", extension: true });
  const url = linkIn(output);
  if (!url) throw new CallError(`sharing ${key}: no link in the answer`);
  await put(record(key), Buffer.from(JSON.stringify({ url, path, until: Date.now() + 7 * DAY })));
  return url;
}

/** Remove the shared copy. The file itself stays. */
export async function unshare(key) {
  const known = await get(record(key));
  if (!known) return;
  await run("sfs", "/rm", { body: { path: JSON.parse(known.toString("utf8")).path, force: true }, maxCost: 0, attempts: 2, timeout: 60 });
  await remove(record(key));
}

/** The first https link in a tool's answer. Monid's own copies ({ download_link }) come before the provider's. */
export function linkIn(answer) {
  const names = ["download_link", "downloadUrl", "download_url", "url"];
  const all = [];
  (function walk(o) {
    if (!o || typeof o !== "object") return;
    if (!Array.isArray(o)) all.push(o);
    Object.values(o).forEach(walk);
  })(answer);
  for (const n of names) for (const o of all) if (typeof o[n] === "string" && /^https?:\/\//.test(o[n])) return o[n].replace(/^http:/, "https:");
  return undefined;
}

/** Fetch a finished file from a tool's link → Buffer. The links expire, so do it right after the run. */
export async function download(url, { maxBytes = 200e6 } = {}) {
  for (let n = 0; ; n++) {
    let why;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (Number(r.headers.get("content-length")) > maxBytes) throw Object.assign(new Error("the file is too large"), { stop: true });
      if (r.ok) {
        const data = Buffer.from(await r.arrayBuffer());
        if (data.length > maxBytes) throw Object.assign(new Error("the file is too large"), { stop: true });
        if (data.length) return data;
        why = "it is empty";
      } else {
        why = `it answered ${r.status}`;
        if (r.status < 500 && r.status !== 429) n = 9;
      }
    } catch (e) {
      if (e.stop) throw e;
      why = e.cause?.code || e.message;
    }
    if (n >= 3) throw new Error(`the download failed: ${why}`);
    await new Promise((done) => setTimeout(done, 2000 * 2 ** n * (timing.second / 1000)));
  }
}
