// Read-only smoke test of a built image: docker run --rm <image> node smoke.mjs
// Starts a second copy of the server, calls the read endpoints, writes
// nothing, and prints SMOKE ALL PASS.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const entry = "packages/dashboard/.next/standalone/packages/dashboard/server.js";
if (!existsSync(entry)) {
  console.error(`missing ${entry}. Build the dashboard before running smoke.`);
  process.exit(1);
}

const PORT = 3990 + Math.floor(Math.random() * 9);
const base = `http://127.0.0.1:${PORT}`;
const child = spawn(process.execPath, [entry], {
  env: { ...process.env, PORT: String(PORT), HOSTNAME: "127.0.0.1" },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stderr.on("data", (d) => process.stderr.write(d));

let fails = 0;
const check = async (name, fn) => {
  try { const note = await fn(); console.log(`ok   ${name}${note ? `  ${note}` : ""}`); }
  catch (e) { fails++; console.log(`FAIL ${name}: ${e.message}`); }
};
const get = async (path) => {
  const r = await fetch(base + path);
  if (!r.ok) throw new Error(`${path} → ${r.status}`);
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
};

try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(base + "/api/health")).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  await check("health", async () => (await get("/api/health")).ok || Promise.reject(new Error("not ok")));
  await check("ui", async () => { const h = await get("/"); if (!h.includes("<title>Google Ads</title>")) throw new Error("page"); });
  await check("state", async () => {
    const s = await get("/api/state");
    if (!s.settings || !Array.isArray(s.campaigns) || !Array.isArray(s.missing)) throw new Error("state");
    return `${s.campaigns.length} campaigns, writes ${s.mode}, daily ${s.settings.daily}`;
  });
  await check("changes", async () => { if (!Array.isArray(await get("/api/changes"))) throw new Error("changes"); });
  await check("keywords", async () => { if (!Array.isArray((await get("/api/keywords")).negatives)) throw new Error("keywords"); });
  await check("runs", async () => { if (!Array.isArray(await get("/api/runs"))) throw new Error("runs"); });
  await check("busy", async () => { if (typeof (await get("/api/busy")).busy !== "boolean") throw new Error("busy"); });
} finally {
  child.kill();
}
console.log(fails ? `SMOKE FAILED (${fails})` : "SMOKE ALL PASS");
process.exit(fails ? 1 : 0);
