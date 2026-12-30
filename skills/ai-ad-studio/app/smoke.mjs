// Read-only smoke test of a built image: docker run --rm <image> node smoke.mjs
// Starts a second copy of the server with the worker off, calls the read endpoints, spends nothing, and prints
// SMOKE ALL PASS.
import { spawn } from "node:child_process";

const PORT = 4990 + Math.floor(Math.random() * 9);
const base = `http://127.0.0.1:${PORT}`;
const child = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: String(PORT), NO_WORKER: "1" }, stdio: ["ignore", "ignore", "inherit"] });

let fails = 0;
const check = async (name, fn) => {
  try { const note = await fn(); console.log(`ok   ${name}${note ? `  ${note}` : ""}`); }
  catch (e) { fails++; console.log(`FAIL ${name}: ${e.message}`); }
};
const get = async (path, want = 200) => {
  const r = await fetch(base + path);
  if (r.status !== want) throw new Error(`${path} → ${r.status}`);
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
};
const must = (ok, what) => { if (!ok) throw new Error(what); };

try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  await check("health", async () => must((await get("/health")).ok, "not ok"));
  await check("ui", async () => must((await get("/")).includes("AI Ad Studio"), "page"));
  await check("config", async () => { const c = await get("/api/config"); must(c.models.length && c.limit, "models"); return c.models.map((m) => m.id).join(", "); });
  await check("busy", async () => must(typeof (await get("/api/busy")).busy === "boolean", "busy"));
  await check("ads", async () => `${(await get("/api/ads")).ads.length}`);
  await check("image library", async () => { const { default: sharp } = await import("sharp"); await sharp({ create: { width: 8, height: 8, channels: 3, background: "#f70" } }).png().toBuffer(); });
  await check("files", async () => { const { get: read } = await import("@app/client/files"); must((await read("uploads/none.png")) === null, "a missing file is not null"); return process.env.FILES_URL ? "R2" : "a local folder"; });
} finally {
  child.kill();
}
console.log(fails ? `SMOKE FAILED (${fails})` : "SMOKE ALL PASS");
process.exit(fails ? 1 : 0);
