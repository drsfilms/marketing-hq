// AI Ad Studio: generate a layered, editable static ad (or split a flat ad into layers), edit it in the
// browser, export PNG. Nothing is public: on Cloudflare the whole app is behind Access.
import http from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import sharp from "sharp";
import { q, one, migrate } from "./lib/db.mjs";
import * as store from "./lib/storage.mjs";
import { prepImage } from "./lib/image.mjs";
import { runAd, release, rewriteCopy, removeBackground, SIZES } from "./lib/pipeline.mjs";
import { AD_LIMIT, Budget, CUTOUT_USD, DEFAULT_MODEL, estimate, IMAGE_MODELS } from "./lib/tools.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const MAX_JOBS = Number(process.env.MAX_JOBS || 3);
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

await migrate();

// ---------- worker (in the web process) ----------
let running = 0;
async function claim() {
  return one(`UPDATE ads SET status='running', stage='Starting', heartbeat_at=now(), updated_at=now()
    WHERE id = (SELECT id FROM ads WHERE status='queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`);
}
async function tick() {
  while (!process.env.NO_WORKER && running < MAX_JOBS) {
    const ad = await claim().catch(() => null);
    if (!ad) return;
    running++;
    work(ad).finally(() => { running--; setTimeout(tick, 50); });
  }
}
const COLUMNS = ["stage", "title", "plan", "steps", "usd", "status", "error", "doc", "original_key", "aspect"];
async function save(id, patch) {
  const names = Object.keys(patch).filter((k) => COLUMNS.includes(k) && patch[k] !== undefined);
  const values = names.map((k) => (patch[k] && typeof patch[k] === "object" ? JSON.stringify(patch[k]) : patch[k]));
  await q(`UPDATE ads SET ${names.map((k, i) => `${k}=$${i + 2}, `).join("")}heartbeat_at=now(), updated_at=now() WHERE id=$1`, [id, ...values]);
}
async function work(ad) {
  const beat = setInterval(() => q("UPDATE ads SET heartbeat_at=now() WHERE id=$1", [ad.id]).catch(() => {}), 20_000);
  const budget = new Budget(AD_LIMIT);
  const usd = () => ad.usd + budget.usd;
  try {
    const { title, ...r } = await runAd(ad, (patch) => save(ad.id, patch), budget);
    await save(ad.id, { ...r, ...(title && { title: String(title) }), usd: usd(), status: "done", stage: null, error: null });
  } catch (e) {
    console.error("ad", ad.id, e);
    await save(ad.id, { status: "error", error: String(e.message || e).slice(0, 500), usd: usd() }).catch(() => {});
  } finally { clearInterval(beat); }
}
// Jobs whose worker stopped (restart, crash) go back in the queue. A live worker beats every 20 s, so a row
// with no beat for 2 minutes belongs to nobody. Checked at boot and every minute; the saved plan and images are
// used again and an unfinished paid call replays by its idempotency key, so a resumed ad pays for no image twice.
const requeueStale = () => q("UPDATE ads SET status='queued', stage='Waiting' WHERE status='running' AND (heartbeat_at IS NULL OR heartbeat_at < now() - interval '2 minutes')").catch(() => {});
if (!process.env.NO_WORKER) {
  await requeueStale();
  setInterval(requeueStale, 60_000);
  setInterval(tick, 2000); tick();
}

// ---------- http ----------
const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
async function body(req, limit = 25 * 1024 * 1024) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw Object.assign(new Error("too large"), { code: 413 }); chunks.push(c); }
  return Buffer.concat(chunks);
}
const readJson = async (req) => { const b = await body(req, 5 * 1024 * 1024); return b.length ? JSON.parse(b.toString("utf8")) : {}; };

function listRow(a) {
  return { id: a.id, title: a.title, mode: a.mode, status: a.status, stage: a.stage, error: a.error, aspect: a.aspect,
    thumb: a.thumb_key ? "/media/" + a.thumb_key : a.original_key ? "/media/" + a.original_key : null, usd: Math.round(a.usd * 1000) / 1000,
    created_at: a.created_at, updated_at: a.updated_at };
}

async function route(req, res) {
  const u = new URL(req.url, "http://x");
  const p = u.pathname;
  const m = req.method;

  if (p === "/health") return json(res, 200, { ok: true });
  // the shared Worker asks this before it lets the container sleep
  if (p === "/api/busy") return json(res, 200, { busy: Boolean(await one("SELECT 1 FROM ads WHERE status IN ('queued','running') LIMIT 1")) });

  // images go through the app (same origin, so the editor can export the canvas without CORS taint)
  if (p.startsWith("/media/") && m === "GET") {
    const key = decodeURIComponent(p.slice(7));
    if (!store.isMedia(key)) return json(res, 400, { error: "bad key" });
    const file = await store.open(key);
    if (!file) return json(res, 404, { error: "not found" });
    const headers = { "content-type": file.headers.get("content-type"), "cache-control": "private, max-age=31536000, immutable" };
    if (file.headers.get("content-length")) headers["content-length"] = file.headers.get("content-length");
    res.writeHead(200, headers);
    return Readable.fromWeb(file.body).on("error", () => res.destroy()).pipe(res);
  }

  if (p === "/api/config" && m === "GET") {
    const use = { "ad.draft": "draft", "ad.final": "final" };
    const models = await Promise.all(Object.entries(IMAGE_MODELS).map(async ([id, v]) => {
      const [usd, one, two] = await Promise.all([0, 1, 2].map((refs) => estimate(id, { refs })));
      return { id, label: use[v.step] ? `${v.label} (${use[v.step]})` : v.label, usd, perRef: Math.round((two - one) * 1000) / 1000 };
    }));
    return json(res, 200, { models, cutout: CUTOUT_USD, limit: AD_LIMIT, sizes: SIZES });
  }

  // upload one image (raw body). Re-encoded + capped at 2048 px; returns its key and size.
  if (p === "/api/upload" && m === "POST") {
    const buf = await body(req);
    let img;
    try { img = await prepImage(buf); } catch { return json(res, 400, { error: "Not an image" }); }
    const key = `uploads/${randomUUID()}.${img.ext}`;
    await store.put(key, img.buf);
    return json(res, 200, { key, url: "/media/" + key, w: img.w, h: img.h });
  }

  if (p === "/api/ads" && m === "GET") {
    const rows = await q("SELECT id,title,mode,status,stage,error,aspect,thumb_key,original_key,usd,created_at,updated_at FROM ads ORDER BY id DESC LIMIT 200");
    return json(res, 200, { ads: rows.map(listRow) });
  }

  if (p === "/api/ads" && m === "POST") {
    const b = await readJson(req);
    const mode = ["generate", "split", "blank"].includes(b.mode) ? b.mode : "generate";
    const aspect = SIZES[b.aspect] ? b.aspect : "1:1";
    const model = IMAGE_MODELS[b.model] ? b.model : DEFAULT_MODEL;
    const refs = (Array.isArray(b.refs) ? b.refs : []).filter(store.isUpload).slice(0, 6);
    if (mode === "generate" && !String(b.prompt || "").trim() && !refs.length) return json(res, 400, { error: "Describe the ad or add a reference image" });
    if (mode === "split" && !store.isUpload(b.source)) return json(res, 400, { error: "Upload the flat ad first" });
    if (mode === "blank") {
      const [W, H] = SIZES[aspect];
      const doc = { v: 1, w: W, h: H, aspect, bg: "#111111", layers: [] };
      const r = await one("INSERT INTO ads (title, mode, aspect, status, doc) VALUES ($1,'blank',$2,'done',$3) RETURNING *", [b.title || "Blank ad", aspect, JSON.stringify(doc)]);
      return json(res, 200, { ad: listRow(r) });
    }
    const title = mode === "split" ? "Split ad" : (String(b.prompt || "").trim().slice(0, 60) || "New ad");
    const r = await one(`INSERT INTO ads (title, mode, prompt, refs, source_key, aspect, model, status, stage)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'queued','Waiting') RETURNING *`,
      [title, mode, String(b.prompt || "").slice(0, 2000), JSON.stringify(refs), mode === "split" ? b.source : null, aspect, model]);
    setTimeout(tick, 10);
    return json(res, 200, { ad: listRow(r) });
  }

  let mm;
  if ((mm = p.match(/^\/api\/ads\/(\d+)$/))) {
    const id = Number(mm[1]);
    if (m === "GET") {
      const a = await one("SELECT * FROM ads WHERE id=$1", [id]);
      if (!a) return json(res, 404, { error: "not found" });
      return json(res, 200, { ad: { ...listRow(a), prompt: a.prompt, refs: a.refs, model: a.model, doc: a.doc, plan: a.plan, warning: (a.plan && a.plan.split_warning) || null,
        original: a.original_key ? "/media/" + a.original_key : null } });
    }
    if (m === "PUT") {
      const b = await readJson(req);
      if (b.doc && (typeof b.doc !== "object" || !Array.isArray(b.doc.layers))) return json(res, 400, { error: "bad doc" });
      const a = await one("UPDATE ads SET doc=COALESCE($2, doc), title=COALESCE($3, title), aspect=COALESCE($4, aspect), updated_at=now() WHERE id=$1 RETURNING id, updated_at",
        [id, b.doc ? JSON.stringify(b.doc) : null, b.title ? String(b.title).slice(0, 120) : null, b.doc && SIZES[b.doc.aspect] ? b.doc.aspect : null]);
      return a ? json(res, 200, { ok: true, updated_at: a.updated_at }) : json(res, 404, { error: "not found" });
    }
    if (m === "DELETE") {
      const a = await one("DELETE FROM ads WHERE id=$1 RETURNING refs, source_key, steps", [id]);
      if (a) release([...a.refs, a.source_key, a.steps.scene?.key], id);
      return json(res, 200, { ok: true });
    }
  }

  if ((mm = p.match(/^\/api\/ads\/(\d+)\/thumb$/)) && m === "POST") {
    const buf = await body(req, 4 * 1024 * 1024);
    const small = await sharp(buf).resize(480, 480, { fit: "inside" }).jpeg({ quality: 80 }).toBuffer();
    const key = `ads/${mm[1]}/thumb-${Date.now()}.jpg`;
    await store.put(key, small, "image/jpeg");
    const [old] = await q("SELECT thumb_key FROM ads WHERE id=$1", [Number(mm[1])]);
    await q("UPDATE ads SET thumb_key=$2 WHERE id=$1", [Number(mm[1]), key]);
    if (old && old.thumb_key && old.thumb_key !== key && /^ads\/\d+\/thumb-\d+\.jpg$/.test(old.thumb_key)) store.remove(old.thumb_key).catch(() => {});
    return json(res, 200, { thumb: "/media/" + key });
  }

  if ((mm = p.match(/^\/api\/ads\/(\d+)\/retry$/)) && m === "POST") {
    await q("UPDATE ads SET status='queued', stage='Waiting', error=null, tries=tries+1 WHERE id=$1 AND status='error'", [Number(mm[1])]);
    setTimeout(tick, 10);
    return json(res, 200, { ok: true });
  }

  if ((mm = p.match(/^\/api\/ads\/(\d+)\/rewrite$/)) && m === "POST") {
    const b = await readJson(req);
    const a = await one("SELECT prompt FROM ads WHERE id=$1", [Number(mm[1])]);
    const r = await rewriteCopy(b.layer || {}, a ? a.prompt : "");
    await q("UPDATE ads SET usd=usd+$2 WHERE id=$1", [Number(mm[1]), r.usd]);
    return json(res, 200, r);
  }

  if (p === "/api/cutout" && m === "POST") {
    const b = await readJson(req);
    if (!store.isMedia(b.key)) return json(res, 400, { error: "bad key" });
    const r = await removeBackground(b.key);
    if (b.ad) await q("UPDATE ads SET usd=usd+$2 WHERE id=$1", [Number(b.ad), r.usd]);
    return json(res, 200, { ...r, url: "/media/" + r.key });
  }

  // static
  if (m === "GET") {
    const file = p === "/" ? "index.html" : p.slice(1);
    const full = join(ROOT, "public", file);
    if (!file.includes("..") && existsSync(full) && statSync(full).isFile()) {
      res.writeHead(200, { "content-type": TYPES[extname(full)] || "application/octet-stream", "cache-control": "no-cache" });
      return res.end(readFileSync(full));
    }
  }
  json(res, 404, { error: "not found" });
}

http.createServer((req, res) => {
  route(req, res).catch((e) => { console.error(e); if (!res.headersSent) json(res, [404, 413].includes(e.code) ? e.code : 500, { error: String(e.message || e) }); });
}).listen(PORT, () => console.log("AI Ad Studio on :" + PORT));
