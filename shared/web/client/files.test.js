// Offline: node --test. A folder, a fake R2 bucket behind the Worker's own handler, and a fake Monid.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileRequest } from "../worker/lib.js";
import { download, dropParts, get, joinParts, linkIn, open, put, putPart, remove, share, startParts, unshare } from "./files.js";
import { timing } from "./index.js";

timing.second = 0;
const dir = mkdtempSync(join(tmpdir(), "files-"));
process.env.FILES_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));

const objects = new Map(), pending = new Map();
const bucket = {
  async createMultipartUpload(key, { httpMetadata }) { const uploadId = `up-${pending.size + 1}`; pending.set(uploadId, { key, httpMetadata, parts: new Map() }); return { uploadId }; },
  resumeMultipartUpload(key, id) {
    const u = pending.get(id);
    return {
      async uploadPart(n, body) { u.parts.set(n, Buffer.from(await new Response(body).arrayBuffer())); return { partNumber: n, etag: `e${n}` }; },
      async complete(list) {
        for (const p of list) assert.equal(p.etag, `e${p.partNumber}`);
        const data = Buffer.concat(list.map((p) => u.parts.get(p.partNumber)));
        objects.set(key, { data, httpMetadata: u.httpMetadata });
        pending.delete(id);
        return { size: data.length };
      },
      async abort() { pending.delete(id); },
    };
  },
  async put(key, body, { httpMetadata }) { objects.set(key, { data: Buffer.from(await new Response(body).arrayBuffer()), httpMetadata }); },
  async delete(key) { objects.delete(key); },
  async get(key, { range } = {}) {
    const o = objects.get(key);
    if (!o) return null;
    const size = o.data.length;
    if (range?.offset >= size) throw new Error("range");
    const start = range?.suffix ? Math.max(0, size - range.suffix) : range?.offset || 0;
    return { body: o.data.subarray(start, range?.length ? start + range.length : size), size, httpMetadata: o.httpMetadata, httpEtag: '"x"' };
  },
};
const calls = [];
const uploads = [];
let answer = () => ({});
let down = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith("http://files.internal/")) return fileRequest(bucket, new Request(u, { ...init, duplex: "half" }));
  if (u.startsWith("https://up.test/")) { uploads.push(Buffer.from(init.body).toString()); return new Response(null); }
  if (u.startsWith("https://dl.test/")) return u.endsWith("gone") ? new Response("no", { status: 404 }) : new Response("bytes");
  const { provider, endpoint, input, maxCost } = JSON.parse(init.body);
  calls.push({ provider, endpoint, body: input.body, maxCost, key: init.headers["idempotency-key"] });
  if (down.includes(provider)) return Response.json({ runId: "r", status: "FAILED", reason: "down", cost: { value: 0 } });
  const output = provider === "sfs" ? { "/put": { uploadUrl: "https://up.test/1" }, "/cat": { url: `https://sfs.test/${calls.length}.jpg` }, "/rm": {} }[endpoint] : answer(input.body);
  return Response.json({ runId: "r", status: "COMPLETED", output, providerResponse: { httpStatus: 200 }, cost: { value: provider === "sfs" ? 0 : 0.02 } });
};

for (const where of ["a folder", "R2"]) {
  test(`files in ${where}: store, read, seek, remove`, async () => {
    if (where === "R2") process.env.FILES_URL = "http://files.internal";
    try {
      assert.equal(await put("ads/1/a.jpg", Buffer.from("0123456789")), "ads/1/a.jpg");
      assert.equal((await get("ads/1/a.jpg")).toString(), "0123456789");
      const whole = await open("ads/1/a.jpg");
      assert.equal(whole.status, 200);
      assert.equal(whole.headers.get("content-type"), "image/jpeg");
      assert.equal(whole.headers.get("content-length"), "10");
      for (const [range, text, header] of [["bytes=2-4", "234", "bytes 2-4/10"], ["bytes=7-", "789", "bytes 7-9/10"], ["bytes=-2", "89", "bytes 8-9/10"], ["bytes=8-99", "89", "bytes 8-9/10"]]) {
        const part = await open("ads/1/a.jpg", { range });
        assert.equal(part.status, 206);
        assert.equal(await part.text(), text);
        assert.equal(part.headers.get("content-range"), header);
      }
      assert.equal((await open("ads/1/a.jpg", { range: "bytes=50-" })).status, 416);
      await remove("ads/1/a.jpg");
      assert.equal(await get("ads/1/a.jpg"), null);
      assert.equal(await open("ads/1/a.jpg"), null);
      for (const bad of ["../x", "a/../../x", "/etc/passwd", "a//b", ""]) await assert.rejects(put(bad, Buffer.from("x")), /not a file key/);
    } finally { delete process.env.FILES_URL; }
  });
}

for (const where of ["a folder", "R2"]) {
  test(`a large file in ${where} arrives in parts, in any order`, async () => {
    if (where === "R2") process.env.FILES_URL = "http://files.internal";
    try {
      const id = await startParts("videos/a.mp4");
      const second = await putPart("videos/a.mp4", id, 2, Buffer.from("world"));
      await assert.rejects(joinParts("videos/a.mp4", id, [second]), /part is missing/);
      await putPart("videos/a.mp4", id, 1, Buffer.from("wrong"));
      const one = await putPart("videos/a.mp4", id, 1, Buffer.from("hello "));
      assert.equal(one.size, 6);
      assert.equal(await get("videos/a.mp4"), null);
      await joinParts("videos/a.mp4", id, [second, one]);
      const whole = await open("videos/a.mp4");
      assert.equal(await whole.text(), "hello world");
      assert.equal(whole.headers.get("content-type"), "video/mp4");
      const left = await startParts("videos/b.mp4");
      await putPart("videos/b.mp4", left, 1, Buffer.from("x"));
      await dropParts("videos/b.mp4", left);
      await assert.rejects(putPart("videos/b.mp4", "../x", 0, Buffer.from("x")), /not a part number/);
      if (where === "R2") assert.equal(pending.size, 0);
    } finally { delete process.env.FILES_URL; }
  });
}

test("a shared link stays the same until its last day, and the copy can be removed", async () => {
  await put("uploads/p.png", Buffer.from("png"));
  calls.length = 0;
  const url = await share("uploads/p.png");
  assert.equal(await share("uploads/p.png"), url);
  assert.deepEqual(calls.map((c) => [c.endpoint, c.maxCost]), [["/put", 0], ["/cat", 0]]);
  assert.deepEqual(uploads, ["png"]);
  const real = Date.now;
  try {
    Date.now = () => real() + 6.5 * 86_400_000;
    assert.notEqual(await share("uploads/p.png"), url); // a fresh link, without another upload
    assert.equal(uploads.length, 1);
  } finally { Date.now = real; }
  await unshare("uploads/p.png");
  await unshare("uploads/p.png");
  assert.equal(calls.filter((c) => c.endpoint === "/rm").length, 1);
  assert.ok(await get("uploads/p.png"));
  await assert.rejects(share("uploads/none.png"), /no such file/);
});

test("links and downloads", async () => {
  assert.equal(linkIn({ data: [{ url: "https://a.test/1" }], image: { download_link: "http://m.test/2" } }), "https://m.test/2");
  assert.equal(linkIn({ text: "https://not-a-field.test" }), undefined);
  assert.equal((await download("https://dl.test/ok")).toString(), "bytes");
  await assert.rejects(download("https://dl.test/gone"), /404/);
  await assert.rejects(download("https://dl.test/ok", { maxBytes: 2 }), /too large/);
});
