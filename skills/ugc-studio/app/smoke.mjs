// Smoke test of a built image: docker run --rm <image> node smoke.mjs
// Starts a second copy of the server with the worker off, calls the read endpoints (nothing is spent), and prints
// SMOKE ALL PASS.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";

if (!existsSync("packages/dashboard/.next/standalone/packages/dashboard/server.js")) {
  console.error("The dashboard is not built. Build it before running smoke.");
  process.exit(1);
}

const PORT = 3990 + Math.floor(Math.random() * 9);
const base = `http://127.0.0.1:${PORT}`;
const child = spawn(process.execPath, ["packages/dashboard/serve.cjs"], {
  env: { ...process.env, PORT: String(PORT), NO_WORKER: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stderr.on("data", (d) => process.stderr.write(d));

let fails = 0;
const check = async (name, fn) => {
  try { const note = await fn(); console.log(`ok   ${name}${note ? `  ${note}` : ""}`); }
  catch (e) { fails++; console.log(`FAIL ${name}: ${e.message}`); }
};
const get = async (path, opts) => {
  const r = await fetch(base + path, opts);
  if (!r.ok) throw new Error(`${path} → ${r.status}`);
  return r.headers.get("content-type")?.includes("json") ? r.json() : r;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { up = (await fetch(base + "/health")).ok; } catch { /* booting */ }
    if (!up) await wait(500);
  }
  if (!up) throw new Error("server did not start");
  await check("health", async () => { if (!(await get("/api/health")).ok) throw new Error("not ok"); });
  await check("ui", async () => {
    const h = await (await get("/")).text();
    if (!h.includes("<title>UGC Studio</title>")) throw new Error("page");
  });
  // A new database first gets its 65 avatars: that counts as work.
  await check("busy", async () => {
    const active = async () => (await get("/api/state")).counts.active > 0;
    for (let i = 0; i < 240 && !(await active()) && (await get("/api/busy")).busy; i++) await wait(500);
    if ((await get("/api/busy")).busy !== (await active())) throw new Error("busy does not match the queue");
  });
  let first;
  await check("state", async () => {
    const s = await get("/api/state");
    first = s.avatars[0];
    if (!first || !s.voices.length) throw new Error("no avatars or no voice");
    return `${s.avatars.length} avatars, ${s.counts.scripts} scripts, ${s.counts.videos} videos`;
  });
  await check("files", async () => {
    const r = await fetch(base + first.thumb, { headers: { range: "bytes=0-99" } });
    if (r.status !== 206) throw new Error(`${r.status}`);
    return `${r.headers.get("content-type")}, ${r.headers.get("content-range")}`;
  });
  await check("board", async () => {
    const [b] = await get("/api/boards");
    const g = await get(`/api/boards/${b.id}`);
    if (!Array.isArray(g.cells)) throw new Error("cells");
    return `${g.scripts.length} scripts x ${g.avatars.length} avatars`;
  });
  await check("estimate", async () => {
    const e = await get("/api/estimate", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: [{ text: "My phones never stop. Click the link." }], avatar_ids: [first.id], engine: "avatar" }) });
    if (!(e.usd > 0 && e.max_usd > e.usd)) throw new Error(JSON.stringify(e).slice(0, 200));
    return `$${e.usd.toFixed(2)}, at most $${e.max_usd.toFixed(2)}`;
  });
  await check("ffmpeg", () => {
    const list = execFileSync("ffmpeg", ["-hide_banner", "-encoders"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
    if (!/ libx264 /.test(list)) throw new Error("no libx264");
  });
  await check("word fixer", () => { execFileSync("python3", ["-c", "import sys; sys.path.insert(0, 'engine'); import fix_words"]); });
} catch (e) {
  fails++;
  console.error("SMOKE ERROR", e);
} finally {
  child.kill();
}
console.log(fails ? `SMOKE FAILED (${fails})` : "SMOKE ALL PASS");
process.exit(fails ? 1 : 0);
