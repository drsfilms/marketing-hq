import { createReadStream, createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { dropParts, get, joinParts, open, PART, put, putPart, startParts, type Part } from "@app/client/files";

// Files the app keeps: imported originals and report files. On Cloudflare they are in the app's own R2 bucket, on a
// laptop in ./.data/files. Everything goes through shared/web's files.js.

export async function storageExists(key: string): Promise<boolean> {
  const file = await open(key, { range: "bytes=0-0" });
  await file?.body?.cancel();
  return file !== null;
}

/** Sends a local file in parts, so its size does not matter. */
export async function uploadFile(localPath: string, key: string): Promise<void> {
  const id = await startParts(key);
  const parts: Part[] = [];
  try {
    for await (const chunk of createReadStream(localPath, { highWaterMark: PART })) parts.push(await putPart(key, id, parts.length + 1, chunk as Buffer));
    if (parts.length) await joinParts(key, id, parts);
    else throw new Error(`${localPath} is empty`);
  } catch (e) {
    await dropParts(key, id).catch(() => {});
    throw e;
  }
}

export async function downloadFile(key: string, localPath: string): Promise<void> {
  const file = await open(key);
  if (!file?.body) throw new Error(`no such stored file: ${key}`);
  await pipeline(Readable.fromWeb(file.body as ReadableStream), createWriteStream(localPath));
}

export async function downloadText(key: string): Promise<string> {
  const data = await get(key);
  if (!data) throw new Error(`no such stored file: ${key}`);
  return data.toString("utf8");
}

export async function uploadText(key: string, body: string, contentType = "application/json"): Promise<void> {
  await put(key, Buffer.from(body), contentType);
}
