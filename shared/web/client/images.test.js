// Offline: node --test client/images.test.js. It tests the copy that app.mjs makes, because models.json is part of it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { models, prepare } from "../app.mjs";

const dir = mkdtempSync(join(tmpdir(), "client-"));
prepare(dir);
const at = (file) => pathToFileURL(join(dir, "packages/client", file)).href;
const { Budget, forgetHealth, runFirst, timing } = await import(at("index.js"));
const { cutout, forgetPrices, image, imageModels, imageUsd, makeImage, seedreamSize } = await import(at("images.js"));
timing.second = 0;

const real = globalThis.fetch;
after(() => { globalThis.fetch = real; rmSync(dir, { recursive: true, force: true }); });

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const spec = (usd1, usd2, ratios, more) => ({ pricing: { resolutions: { "1K": { usd: usd1 }, "2K": { usd: usd2 } }, ...(more && { inputImages: { included: more[0], additional: { usd: more[1] } } }) }, constraints: { aspectRatios: ratios } });
const LIST = {
  image: { "seedream-v5-5": spec(0.03, 0.06, ["1:1", "3:4", "9:16"]), "nano-banana-3": spec(0.13, 0.14, ["1:1", "4:5"]), "nano-banana-2-1": spec(0.1, 0.14, ["1:1", "4:5"]), "krea-3": spec(0.07, 0.1, ["1:1", "4:5"]) },
  inpaint: { "seedream-v5-5-edit": spec(0.03, 0.06, ["auto", "1:1", "3:4"], [0, 0.012]), "nano-banana-3-edit": spec(0.13, 0.15, ["auto", "4:5"], [1, 0.0023]), "nano-banana-2-1-edit": spec(0.1, 0.14, ["auto", "4:5"], [1, 0.002]), "krea-3-edit": spec(0.07, 0.1, ["auto", "4:5"], [0, 0.025]) },
};
let calls, venice, monid;
beforeEach(() => {
  calls = []; forgetHealth(); forgetPrices();
  venice = () => new Response(PNG, { headers: { "content-type": "image/png" } });
  monid = () => ({ status: "COMPLETED", output: { data: [{ url: "https://img.test/a" }] }, providerResponse: { httpStatus: 200 }, cost: { value: 0.02 } });
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "img.test") return new Response(PNG);
    if (u.pathname === "/api/v1/models") return Response.json({ data: Object.entries(LIST[u.searchParams.get("type")]).map(([id, model_spec]) => ({ id, model_spec })) });
    const b = JSON.parse(init.body);
    if (u.hostname === "api.venice.ai") { calls.push({ venice: b.model || b.modelId, path: u.pathname, b, auth: init.headers.authorization }); return venice(b); }
    calls.push({ monid: b.endpoint, b: b.input.body, maxCost: b.maxCost });
    return Response.json({ runId: "r", ...monid(b) });
  };
});
const asked = () => calls.map((c) => c.venice || c.monid.split("/").pop());
const error = (status, body = {}) => () => Response.json(body, { status });
const URLS = ["https://x.test/1.png", "https://x.test/2.png"];

test("Venice first, with its own fields and its live price", async () => {
  const budget = new Budget(1);
  const r = await makeImage({ step: "ad.draft", prompt: "a mug", width: 1080, height: 1350 }, { budget });
  assert.deepEqual([r.provider, r.usd, r.data.equals(PNG)], ["venice", 0.03, true]);
  assert.equal(budget.usd, 0.03);
  assert.equal(calls[0].path, "/api/v1/image/generate");
  assert.equal(calls[0].b.aspect_ratio, "3:4"); // Seedream has no 4:5 there
  assert.equal(calls[0].b.return_binary, true);
  await makeImage({ step: "ad.final", prompt: "a mug", images: URLS, width: 1080, height: 1350 }, { budget });
  assert.deepEqual([calls[1].venice, calls[1].path, calls[1].b.resolution, calls[1].b.aspect_ratio, calls[1].b.images.length], ["nano-banana-3-edit", "/api/v1/image/multi-edit", "2K", "4:5", 2]);
  assert.ok(Math.abs(budget.usd - 0.03 - 0.1523) < 1e-9);
  await makeImage({ prompt: "remove it", images: [URLS[0]], width: 1200, height: 628, keepShape: true });
  assert.equal(calls[2].b.aspect_ratio, "auto");
});

test("no key or no credits: Monid takes over, and Venice goes to the back of the queue", async () => {
  for (const answer of [error(401), error(402, { error: "Insufficient balance" }), error(402, { x402Version: 2 })]) {
    calls = []; forgetHealth(); venice = answer;
    const r = await makeImage({ prompt: "a mug", width: 1080, height: 1350 });
    assert.deepEqual([r.provider, r.usd], ["monid", 0.02]);
    assert.deepEqual(asked(), ["seedream-v5-5", "seedream-5.5"]);
    assert.equal(calls[1].b.size, "1080x1350");
  }
  calls = [];
  await makeImage({ prompt: "another" });
  assert.deepEqual(asked(), ["seedream-5.5"], "it is not asked first again");
});

test("every image model has a backup on another provider", async () => {
  for (const id of Object.keys(imageModels())) {
    calls = []; forgetHealth(); venice = error(402);
    monid = (b) => (b.endpoint.includes("seedream") ? { status: "FAILED", reason: "down" } : { status: "COMPLETED", output: { image: { url: "https://img.test/a" } }, cost: { value: 0.06 } });
    assert.equal((await makeImage({ model: id, prompt: "x" })).model, "/v1/image/nano-banana-2.1", id);
    forgetHealth();
    monid = (b) => (b.endpoint.includes("nano") ? { status: "FAILED", reason: "down" } : { status: "COMPLETED", output: { image: { url: "https://img.test/a" } }, cost: { value: 0.02 } });
    assert.equal((await makeImage({ model: id, prompt: "x" })).model, "/v1/image/seedream-5.5", id);
  }
});

test("a broken Venice and a missing price list are passed over; a lost answer counts as paid", async () => {
  venice = error(500);
  assert.equal((await makeImage({ prompt: "x" })).provider, "monid");
  venice = () => { throw new TypeError("fetch failed"); };
  const budget = new Budget(1);
  const r = await makeImage({ prompt: "x" }, { budget });
  assert.ok(Math.abs(budget.usd - 0.05) < 1e-9 && Math.abs(r.usd - 0.05) < 1e-9, `${budget.usd}`);
  const mine = globalThis.fetch;
  globalThis.fetch = (url, init) => (String(url).includes("/models?") ? Promise.reject(new TypeError("offline")) : mine(url, init));
  forgetPrices(); calls = [];
  assert.equal((await makeImage({ prompt: "x" })).provider, "monid");
  assert.deepEqual(asked(), ["seedream-5.5"]);
});

test("a content refusal is not sent on to anybody else", async () => {
  venice = error(422, { error: "blocked" });
  await assert.rejects(makeImage({ prompt: "x" }), { code: "REFUSED" });
  venice = () => new Response(PNG, { headers: { "content-type": "image/png", "x-venice-is-content-violation": "true" } });
  await assert.rejects(makeImage({ prompt: "x" }), { code: "REFUSED", usd: 0.03 });
  assert.deepEqual(asked(), ["seedream-v5-5", "seedream-v5-5"]);
  venice = error(402); calls = [];
  monid = () => ({ status: "COMPLETED", output: null, providerResponse: { httpStatus: 400, error: "content policy" }, cost: { value: 0 } });
  await assert.rejects(makeImage({ prompt: "x" }), { code: "REFUSED" });
  assert.equal(calls.length, 2);
});

test("a dear model gives way to a cheaper one when the limit is near", async () => {
  const budget = new Budget(0.09);
  await makeImage({ step: "ad.final", prompt: "x" }, { budget });
  assert.deepEqual(asked(), ["nano-banana-2.1"]);
  await assert.rejects(makeImage({ step: "ad.final", prompt: "x" }, { budget: new Budget(0.01) }), { code: "BUDGET" });
});

test("the price that an app shows is the first provider's", async () => {
  assert.equal(await imageUsd({ step: "ad.draft" }), 0.03);
  assert.ok(Math.abs(await imageUsd({ step: "ad.draft", inputs: 2 }) - 0.054) < 1e-9);
  assert.deepEqual(Object.entries(imageModels()).slice(0, 2).map(([id, m]) => [id, m.label, m.step]), [["seedream-5.5", "Seedream 5.5", "ad.draft"], ["nano-banana-3", "Nano Banana 3", "ad.final"]]);
  await assert.rejects(image({ step: "nope", prompt: "x" }), /no such step/);
  await assert.rejects(image({ model: "muse-video-2", prompt: "x" }), /no such image model/);
});

test("a project's marketing-models.json is laid over the shared one", () => {
  const project = mkdtempSync(join(tmpdir(), "project-"));
  try {
    writeFileSync(join(project, "marketing-models.json"), JSON.stringify({ providers: ["monid"], steps: { "ad.final": { model: "krea-3" }, "ad.draft": { resolution: "2K" } }, models: { "krea-3": { fallback: "nano-banana-2.1" } } }));
    const m = models(project);
    assert.deepEqual(m.providers, ["monid"]);
    assert.deepEqual(m.steps["ad.final"], { model: "krea-3" }); // the old model's resolution is gone with it
    assert.deepEqual(m.steps["ad.draft"], { model: "seedream-5.5", resolution: "2K" });
    assert.equal(m.models["krea-3"].fallback, "nano-banana-2.1");
    assert.ok(m.models["krea-3"].venice.text);
    writeFileSync(join(project, "marketing-models.json"), JSON.stringify({ steps: { "ad.final": { model: "gone" } } }));
    assert.throws(() => models(project), /unknown model gone/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("Monid: Seedream keeps the exact shape, Nano Banana takes the nearest", async () => {
  assert.equal(seedreamSize(1080, 1350), "1080x1350");
  for (const [w, h] of [[400, 400], [4000, 3000], [300, 1200]]) {
    const [a, b] = seedreamSize(w, h).split("x").map(Number);
    assert.ok(a * b >= 921_600 && a * b <= 2_601_123 && Math.abs(a / b - w / h) < 0.01, `${a}x${b}`);
  }
  venice = error(402);
  await makeImage({ step: "ad.final", prompt: "x", images: [URLS[0]], width: 1080, height: 1350 });
  const { monid: endpoint, b } = calls.at(-1);
  assert.deepEqual([endpoint, b.aspect_ratio, b.image_size, b.images], ["/v1/image/nano-banana-2.1-edit", "4:5", "2K", [URLS[0]]]);
});

test("cutout: a layer with its place and the empty picture, or Topaz", async () => {
  const layer = { z_index: 1, url: "https://img.test/layer", bounding_box: { absolute: [10, 20, 30, 40], normalized: [100, 200, 300, 400] }, name: "wallet" };
  const answer = (output) => ({ status: "COMPLETED", output, cost: { value: 0.05 } });
  monid = () => answer({ data: [{ z_index: 0, url: "https://img.test/base" }, layer] });
  const routes = cutout({ image: URLS[0], subject: "the wallet", width: 1080, height: 1080 });
  assert.deepEqual((await runFirst(routes)).output, { url: "https://img.test/layer", box: [0.1, 0.2, 0.3, 0.4], base: "https://img.test/base" });
  monid = (b) => answer(b.provider === "topaz" ? { download_url: "https://img.test/t" } : { data: [{ z_index: 0, url: "https://img.test/base" }] });
  const r = await runFirst(routes);
  assert.deepEqual(r.output, { url: "https://img.test/t" });
  assert.equal(r.route.provider, "topaz");
});
