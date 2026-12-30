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
  await check("ui", async () => { const h = await get("/"); if (!h.includes("<title>Analytics</title>")) throw new Error("page"); });
  await check("state", async () => { const s = await get("/api/state"); if (!Array.isArray(s.boards) || !Array.isArray(s.datasets)) throw new Error("state"); return `${s.boards.length} boards, ${s.datasets.length} files, Google ${s.google ? "on" : "off"}, database ${s.database ? "on" : "off"}`; });
  await check("sample board", async () => { const b = await get("/api/boards/sample"); if (b.board.layout !== "A" || b.daily.length !== 30 || !b.groups.length) throw new Error("numbers"); });
  await check("busy", async () => { if (typeof (await get("/api/busy")).busy !== "boolean") throw new Error("busy"); });
} finally {
  child.kill();
}
console.log(fails ? `SMOKE FAILED (${fails})` : "SMOKE ALL PASS");
process.exit(fails ? 1 : 0);
