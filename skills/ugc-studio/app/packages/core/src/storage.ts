// Files: R2 on Cloudflare, ./.data/files on this machine (FILES_DIR). See shared/web/README.md.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { get, open, put } from "@app/client/files";

export { open, put as putBuffer, remove as del, share, unshare } from "@app/client/files";

export async function putFile(key: string, path: string): Promise<string> {
  return put(key, await readFile(path));
}

export async function getFile(key: string, path: string): Promise<string> {
  const data = await get(key);
  if (!data) throw new Error(`no such file: ${key}`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
  return path;
}

export async function exists(key: string): Promise<boolean> {
  const r = await open(key, { range: "bytes=0-0" });
  await r?.body?.cancel();
  return !!r;
}
