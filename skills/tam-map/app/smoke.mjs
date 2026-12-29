// Read-only smoke test of a built image: docker run --rm <image> node smoke.mjs
// Starts a second copy of the server with the worker off, calls the read endpoints, spends nothing, and prints
// SMOKE ALL PASS.
import { spawn } from "node:child_process";

const PORT = 3990 + Math.floor(Math.random() * 9);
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
  await check("ui", async () => must((await get("/")).includes("TAM Map"), "page"));
  await check("meta", async () => { const m = await get("/api/meta"); must(m.sources.length === 4 && m.daily, "sources"); return `daily at ${m.daily}`; });
  await check("busy", async () => must(typeof (await get("/api/busy")).busy === "boolean", "busy"));
  await check("team API needs a key", async () => { await get("/v1/workspaces", 401); });
  await check("workspaces", async () => { const all = await get("/api/workspaces"); if (all[0]) await get(`/api/w/${all[0].slug}/overview`); return `${all.length}`; });
} finally {
  child.kill();
}
console.log(fails ? `SMOKE FAILED (${fails})` : "SMOKE ALL PASS");
process.exit(fails ? 1 : 0);
