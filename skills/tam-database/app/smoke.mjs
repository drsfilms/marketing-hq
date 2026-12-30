// Read-only smoke test of a built image: docker run --rm -e DATABASE_URL=… <image> node smoke.mjs
// Starts a second copy of the server, opens every page and the read endpoints, buys nothing, and prints SMOKE ALL PASS.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const entry = "packages/dashboard/.next/standalone/packages/dashboard/server.js";
if (!existsSync(entry)) {
  console.error(`missing ${entry}. Build the dashboard before running smoke.`);
  process.exit(1);
}

const PORT = 3990 + Math.floor(Math.random() * 9);
const KEY = "smoke-test-admin-key";
const base = `http://127.0.0.1:${PORT}`;
const child = spawn(process.execPath, [entry], {
  env: { ...process.env, PORT: String(PORT), HOSTNAME: "127.0.0.1", ADMIN_KEY: KEY },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stderr.on("data", (d) => process.stderr.write(d));

let fails = 0;
const check = async (name, fn) => {
  try { const note = await fn(); console.log(`ok   ${name}${note ? `  ${note}` : ""}`); }
  catch (e) { fails++; console.log(`FAIL ${name}: ${e.message}`); }
};
const get = async (path, headers = {}) => {
  const r = await fetch(base + path, { headers });
  if (!r.ok) throw new Error(`${path} gave ${r.status}`);
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
};
const status = async (path, options) => (await fetch(base + path, options)).status;

try {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(base + "/api/health")).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  await check("health", async () => (await get("/api/health")).ok || Promise.reject(new Error("not ok")));
  for (const [path, text] of [["/", "Accounts"], ["/top", "Top"], ["/plays", "Plays"], ["/segments", "Saved segments"], ["/fields", "Data dictionary"], ["/admin", "Admin"]]) {
    await check(`page ${path}`, async () => { if (!(await get(path)).includes(text)) throw new Error(`no "${text}" on it`); });
  }
  await check("read API needs a key", async () => { const s = await status("/api/v1/accounts"); if (s !== 401) throw new Error(`gave ${s}`); });
  await check("admin API needs the admin key", async () => { const s = await status("/api/admin/run", { method: "POST", body: '{"script":"admin","args":["stats"]}' }); if (s !== 401) throw new Error(`gave ${s}`); });
  await check("admin command", async () => {
    let r = await (await fetch(base + "/api/admin/run", { method: "POST", headers: { "x-admin-key": KEY }, body: '{"script":"admin","args":["stats"]}' })).json();
    for (let i = 0; i < 6 && !r.done; i++) r = await get(`/api/admin/run?id=${r.id}`, { "x-admin-key": KEY });
    if (r.code !== 0) throw new Error(JSON.stringify(r).slice(0, 500));
  });
  await check("busy", async () => { if ((await get("/api/busy")).busy !== false) throw new Error("busy"); });
} finally {
  child.kill();
}
console.log(fails ? `SMOKE FAILED (${fails})` : "SMOKE ALL PASS");
process.exit(fails ? 1 : 0);
