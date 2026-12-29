// Offline checks: the product cutout, doc building, server routes, whole ads on fake tools, the CLI. No paid calls.
import "./test-env.mjs";   // first: clears the real database, bucket and keys
import assert from "node:assert/strict";
import sharp from "sharp";
import { heroCutout, placed } from "./lib/mask.mjs";
import { buildDoc, nearestAspect, canvasFor } from "./lib/pipeline.mjs";

let n = 0; const ok = (m) => { n++; console.log("ok", n, m); };

// a 400x400 dark scene with a 120x160 orange box and a green "plant" that is in both scene and plate
const W = 400, H = 400;
const base = () => sharp({ create: { width: W, height: H, channels: 3, background: "#1a1a1a" } });
const plant = await sharp({ create: { width: 60, height: 90, channels: 3, background: "#2f8f3a" } }).png().toBuffer();
const box = await sharp({ create: { width: 120, height: 160, channels: 3, background: "#ff6a1a" } }).png().toBuffer();
const plate = await base().composite([{ input: plant, left: 40, top: 220 }]).png().toBuffer();
const scene = await base().composite([{ input: plant, left: 40, top: 220 }, { input: box, left: 140, top: 150 }]).png().toBuffer();
// what a background remover gives: plant + box opaque
const alphaRaw = Buffer.alloc(W * H * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const i = (y * W + x) * 4; const inBox = x >= 140 && x < 260 && y >= 150 && y < 310; const inPlant = x >= 40 && x < 100 && y >= 220 && y < 310;
  alphaRaw[i + 3] = inBox || inPlant ? 255 : 0;
}
const cut = await sharp(alphaRaw, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();

const r = await heroCutout(scene, plate, cut);
assert.ok(r, "found a product");
assert.ok(Math.abs(r.box.x - 140) <= 3 && Math.abs(r.box.y - 150) <= 3, "box starts at the product " + JSON.stringify(r.box));
assert.ok(Math.abs(r.box.w - 120) <= 6 && Math.abs(r.box.h - 160) <= 6, "box is product-sized " + JSON.stringify(r.box));
ok("cutout picks the product, not the plant");

const none = await heroCutout(plate, plate, cut);
assert.equal(none, null); ok("no change → no product");

const alone = await heroCutout(scene, null, await placed(box, [140 / W, 150 / H, 260 / W, 310 / H], W, H));
assert.ok(Math.abs(alone.box.x - 140) <= 2 && Math.abs(alone.box.w - 120) <= 4, "the layer sits in its box " + JSON.stringify(alone.box));
assert.equal((await heroCutout(scene, null, cut, { all: true })).box.x, 38); ok("a layer of the product is placed by its box; all = every part");

const doc = buildDoc({ aspect: "4:5", scene: { w: 928, h: 1152 }, bgKey: "ads/1/bg.png", heroKey: "ads/1/p.png", hero: { box: { x: 100, y: 200, w: 300, h: 400 } },
  blocks: [{ name: "Headline", kind: "stack", box: [50, 100, 250, 900], font: "Anton", weight: 900, items: [{ text: "BUY [NOW]", size: 60, color: "#FFF" }] },
    { name: "CTA", kind: "button", box: [880, 300, 950, 700], items: [{ text: "SHOP", size: 40, color: "#fff" }] },
    { name: "Bad", kind: "stack", box: [0, 0, 10, 10], items: [{ text: "  " }] }], accent: "#e8542a", productName: "the orange mug" });
assert.equal(doc.w, 1080); assert.equal(doc.h, 1350);
assert.deepEqual(doc.layers.map((l) => l.name), ["Background", "Orange mug", "Headline", "CTA"]);
assert.equal(doc.layers[2].items[0].hl, "#e8542a"); assert.equal(doc.layers[2].items[0].color, "#ffffff");
assert.equal(doc.layers[3].items[0].bg, "#e8542a");
assert.equal(doc.layers[2].items[0].size, Math.round(60 * 1080 / 1000));
ok("buildDoc: layers, colors, sizes, empty blocks dropped");
assert.equal(nearestAspect(1000, 1250), "4:5"); assert.equal(nearestAspect(1080, 1920), "9:16"); assert.equal(nearestAspect(800, 790), "1:1");
ok("nearestAspect");

// server routes
process.env.PORT = "4391";
await import("./server.mjs");
const base_ = "http://127.0.0.1:4391";
const j = (p, o) => fetch(base_ + p, o).then(async (x) => ({ status: x.status, body: await x.json() }));
assert.equal((await j("/health")).body.ok, true);
const up = await j("/api/upload", { method: "POST", body: scene });
assert.equal(up.status, 200); assert.match(up.body.key, /^uploads\/.+\.(jpg|png)$/); ok("upload");
const blank = await j("/api/ads", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "blank", aspect: "9:16" }) });
assert.equal(blank.body.ad.status, "done");
const got = await j("/api/ads/" + blank.body.ad.id);
assert.equal(got.body.ad.doc.h, 1920); ok("blank ad");
const put = await j("/api/ads/" + blank.body.ad.id, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ doc: { ...got.body.ad.doc, layers: [{ id: "a", type: "text" }] }, title: "Renamed" }) });
assert.equal(put.status, 200);
assert.equal((await j("/api/ads/" + blank.body.ad.id)).body.ad.title, "Renamed"); ok("save doc + title");
assert.equal((await j("/api/ads", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "generate" }) })).status, 400); ok("generate needs a brief or images");
assert.equal((await j("/media/../../etc/passwd")).status, 404); assert.equal((await j("/media/secrets/x")).status, 400); ok("media path guard");
const media = await fetch(base_ + "/media/" + up.body.key); assert.equal(media.status, 200); assert.match(media.headers.get("content-type"), /^image\/(jpeg|png)$/); ok("media serves uploads");
assert.equal((await fetch(base_ + "/media/uploads/none.png")).status, 404);

// whole ads, on fake tools
{
  const { forgetHealth, timing } = await import("@app/client");
  timing.second = 0;
  const real = globalThis.fetch;
  const log = [];
  let down = [];
  const spec = (id, usd) => ({ id, model_spec: { pricing: { resolutions: { "1K": { usd }, "2K": { usd } }, inputImages: { included: 0, additional: { usd: 0.012 } } }, constraints: { aspectRatios: ["1:1", "3:4", "9:16"] } } });
  const files = { "https://img.test/scene": scene, "https://img.test/plate": plate, "https://img.test/layer": box, "https://img.test/cut": cut };
  const plan = { title: "Mug sale", product: "the orange mug", scene: "A mug. No text.", accent: "#ff0000", blocks: [{ name: "Headline", kind: "stack", box: [50, 100, 250, 900], items: [{ text: "BUY [NOW]", size: 60 }] }] };
  const answers = {
    "/v1/image/seedream-5.5": (b) => ({ data: [{ url: /^Remove the orange mug/.test(b.prompt) ? "https://img.test/plate" : "https://img.test/scene" }] }),
    "/v1/image/nano-banana-2.1": () => ({ image: { download_link: "https://img.test/scene" } }),
    "/v1/image/nano-banana-2.1-edit": (b) => ({ image: { download_link: /^Remove the orange mug/.test(b.prompt) ? "https://img.test/plate" : "https://img.test/scene" } }),
    "/v1/image/seedream-5.5-layers": () => ({ data: [{ z_index: 0, url: "https://img.test/plate" }, { z_index: 1, url: "https://img.test/layer", bounding_box: { normalized: [350, 375, 650, 775] } }] }),
    "/image/remove-background": () => ({ download_url: "https://img.test/cut" }),
    "/put": () => ({ uploadUrl: "https://up.test/x" }), "/cat": (b) => ({ url: `https://sfs.test/${b.path}` }), "/rm": () => ({}),
  };
  const cost = { bytedance: 0.03, gemini: 0.05, topaz: 0.1, sfs: 0 };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("http://127.0.0.1")) return real(url, init);
    if (files[u]) return new Response(files[u]);
    if (u.startsWith("https://up.test/")) return new Response(null);
    if (u.includes("api.venice.ai/api/v1/models")) return Response.json({ data: ["seedream-v5-5", "nano-banana-3"].map((m, i) => spec(m + (u.endsWith("inpaint") ? "-edit" : ""), [0.03, 0.14][i])) });
    const b = JSON.parse(init.body);
    if (u.includes("api.venice.ai")) {
      log.push({ endpoint: `/venice/${b.modelId || b.model}`, body: b });
      if (down.includes("venice")) return Response.json({ error: "Insufficient balance" }, { status: 402 });
      return new Response(/^Remove the orange mug/.test(b.prompt) ? plate : scene, { headers: { "content-type": "image/png" } });
    }
    if (u.includes("chat/completions")) {
      log.push({ llm: b.model, images: b.messages.at(-1).content.filter?.((x) => x.type === "image_url").length || 0 });
      const text = /Rewrite the copy/.test(JSON.stringify(b.messages)) ? { options: [["GET [IT]"], ["a", "b"]] } : plan;
      return Response.json({ choices: [{ message: { content: JSON.stringify(text) }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 500 } });
    }
    log.push({ endpoint: b.endpoint, body: b.input.body, key: init.headers["idempotency-key"] });
    if (down.includes(b.provider) || down.includes(b.endpoint)) return Response.json({ runId: "r", status: "FAILED", reason: "down", cost: { value: 0 } });
    return Response.json({ runId: "r", status: "COMPLETED", output: answers[b.endpoint](b.input.body), providerResponse: { httpStatus: 200 }, cost: { value: cost[b.provider] } });
  };
  const post = (path, body) => j(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const finished = async (id) => {
    for (let i = 0; i < 200; i++) { const { ad } = (await j("/api/ads/" + id)).body; if (["done", "error"].includes(ad.status)) return ad; await new Promise((s) => setTimeout(s, 50)); }
    throw new Error("the ad never finished");
  };
  const paid = () => log.filter((c) => c.endpoint && !["/put", "/cat", "/rm"].includes(c.endpoint)).map((c) => c.endpoint.split("/").pop());
  const start = async (body) => { log.length = 0; return (await post("/api/ads", body)).body.ad.id; };

  let ad = await finished(await start({ mode: "generate", prompt: "Mug ad", refs: [up.body.key], aspect: "1:1" }));
  assert.equal(ad.status, "done", ad.error);
  assert.deepEqual(paid(), ["seedream-v5-5-edit", "seedream-5.5-layers"]);
  assert.deepEqual(ad.doc.layers.map((l) => l.name), ["Background", "Orange mug", "Headline"]);
  assert.equal(ad.warning, null); assert.equal(ad.title, "Mug sale");
  assert.ok(Math.abs(ad.doc.layers[1].x - 140 * 2.7) < 8 && Math.abs(ad.doc.layers[1].w - 120 * 2.7) < 14, "the product stays where it was");
  assert.ok(ad.usd > 0.06 && ad.usd < 0.1, "cost " + ad.usd);
  assert.equal(log.find((c) => c.llm).images, 1);
  assert.equal(log.filter((c) => c.endpoint === "/rm").length, 2, "both outside copies are removed");
  assert.equal((await j("/api/busy")).body.busy, false);
  ok("generate: plan, scene on Venice, layers");

  const { models } = (await j("/api/config")).body;
  assert.deepEqual(models.slice(0, 2).map((m) => [m.id, m.label, m.usd, m.perRef]), [["seedream-5.5", "Seedream 5.5 (draft)", 0.118, 0.012], ["nano-banana-3", "Nano Banana 3 (final)", 0.228, 0.012]]);
  ad = await finished(await start({ mode: "generate", prompt: "Mug ad", model: "nano-banana-3" }));
  assert.equal(ad.status, "done", ad.error);
  assert.deepEqual([paid()[0], log.find((c) => c.endpoint?.startsWith("/venice")).body.resolution], ["nano-banana-3", "2K"]);
  ok("the final model, and the prices of both");

  down = ["venice"]; forgetHealth();
  ad = await finished(await start({ mode: "generate", prompt: "Mug ad", refs: [up.body.key] }));
  assert.equal(ad.status, "done", ad.error);
  assert.deepEqual(paid(), ["seedream-v5-5-edit", "seedream-5.5", "seedream-5.5-layers"]);
  ok("no Venice credits: the same model on Monid");

  down = ["venice", "bytedance"]; forgetHealth();
  ad = await finished(await start({ mode: "generate", prompt: "Mug ad", refs: [up.body.key] }));
  assert.equal(ad.status, "done", ad.error);
  assert.ok(["nano-banana-2.1-edit", "remove-background"].every((e) => paid().includes(e)), paid().join());
  assert.equal(ad.doc.layers[1].name, "Orange mug"); assert.ok(ad.usd < 0.5);
  ok("backups: Nano Banana for the images, Topaz for the cutout");

  down = ["venice", "bytedance", "gemini"]; forgetHealth();
  const id = await start({ mode: "generate", prompt: "Mug ad" });
  ad = await finished(id);
  assert.equal(ad.status, "error"); assert.equal(ad.plan.title, "Mug sale");
  const failedKey = log.find((c) => c.endpoint?.endsWith("seedream-5.5")).key;
  down = ["venice"]; forgetHealth(); log.length = 0;
  await post(`/api/ads/${id}/retry`);
  await new Promise((s) => setTimeout(s, 30));
  ad = await finished(id);
  assert.equal(ad.status, "done", ad.error);
  assert.equal(log.filter((c) => c.llm).length, 0, "the plan is not paid twice");
  assert.notEqual(log.find((c) => c.endpoint?.endsWith("seedream-5.5")).key, failedKey);
  ok("a failed ad keeps its plan, and Retry goes on from there");

  const { one, q } = await import("./lib/db.mjs");
  await q("UPDATE ads SET status='queued', steps = steps - 'cut' WHERE id=$1", [id]); log.length = 0; // as after a restart between two steps
  await new Promise((s) => setTimeout(s, 2100));
  ad = await finished(id);
  assert.deepEqual(paid(), ["seedream-5.5-layers"]); ok("after a restart, finished images are used again");

  down = ["/v1/image/seedream-5.5-layers", "topaz"]; forgetHealth();
  ad = await finished(await start({ mode: "split", source: up.body.key }));
  assert.equal(ad.status, "done", ad.error);
  assert.equal(log[0].llm, "google/gemini-3.8-flash"); assert.match(ad.warning, /cutout failed/);
  assert.deepEqual(ad.doc.layers.map((l) => l.name), ["Background", "Headline"]); assert.equal(ad.original, "/media/" + up.body.key);
  ok("split: without a cutout the ad still has its text layers, and says why");

  down = []; forgetHealth();
  const c = await post("/api/cutout", { key: up.body.key, ad: ad.id });
  assert.equal(c.status, 200, c.body.error); assert.match(c.body.key, /^uploads\/.+-cut-\w+\.png$/); assert.ok(Math.abs(c.body.w - 120) <= 6);
  assert.equal((await post("/api/cutout", { key: "uploads/none.png" })).status, 404);
  const rw = await post(`/api/ads/${ad.id}/rewrite`, { layer: { name: "Headline", kind: "stack", items: [{ text: "BUY [NOW]" }] } });
  assert.deepEqual(rw.body.options, [["GET [IT]"]]);
  const row = await one("SELECT usd FROM ads WHERE id=$1", [ad.id]);
  assert.ok(row.usd > ad.usd + 0.03, "both are added to the ad's cost"); ok("remove background, rewrite");
  assert.equal((await j("/api/ads/" + ad.id, { method: "DELETE" })).status, 200);
  assert.equal((await j("/api/ads/" + ad.id)).status, 404); ok("delete");
  globalThis.fetch = real;
}
// cli (own PGlite folder, a separate process; queues rows the worker would pick up)
{
  const { execFileSync } = await import("node:child_process");
  const { rmSync } = await import("node:fs");
  // no network: without Venice's price list the price is Monid's
  const env = { ...process.env, PGLITE_DIR: "./.data/test-cli", NODE_OPTIONS: "--import=data:text/javascript,globalThis.fetch=async()=>{throw(new(Error)('offline'))}" };
  rmSync("./.data/test-cli", { recursive: true, force: true });
  const cli = (...a) => execFileSync("node", ["cli.mjs", ...a], { env }).toString();
  assert.match(cli("generate", "Travel mug Christmas ad", "--aspect", "4:5"), /queued ad 1 \(4:5, seedream-5.5, about \$0\.11, at most \$0\.50/);
  assert.match(cli("split", "uploads/flat.png"), /queued split 2/);
  assert.throws(() => execFileSync("node", ["cli.mjs", "split", "../etc/x"], { env, stdio: "pipe" }));
  for (const bad of ["delete from ads", "with gone as (delete from ads returning *) select * from gone", "select 1; delete from ads"])
    assert.throws(() => execFileSync("node", ["cli.mjs", "sql", bad], { env, stdio: "pipe" }), bad);
  assert.match(cli("sql", "select count(*)::int n from ads"), /2/);
  const list = cli("list");
  assert.match(list, /queued .*generate 4:5/); assert.match(list, /split/);
  assert.equal(JSON.parse(cli("show", "1")).prompt, "Travel mug Christmas ad");
  rmSync("./.data/test-cli", { recursive: true, force: true });
  ok("cli: generate, split, guards, list, show");
}
{
  assert.deepEqual(canvasFor(1080, 1350), { aspect: "4:5", size: [1080, 1350] });
  const wide = canvasFor(1200, 628);   // 1.91:1 Facebook link ad keeps its shape
  assert.equal(wide.aspect, "custom"); assert.deepEqual(wide.size, [1080, 565]);
  assert.equal(buildDoc({ aspect: "custom", size: wide.size, blocks: [] }).h, 565);
  ok("split canvas keeps the ad's own shape");
}
console.log(`\n${n} checks passed`);
process.exit(0);
