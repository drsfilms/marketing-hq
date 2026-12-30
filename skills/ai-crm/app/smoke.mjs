// Read-only smoke test, run inside the deployed image:
//   node smoke.mjs             free; writes nothing
//   node smoke.mjs --paid      also one small model call (under $0.001)
// Starts a second copy of the server with the job worker off and calls it the way the page, an agent and Cloudflare do.
import { spawn } from "node:child_process";

const PORT = 3990 + Math.floor(Math.random() * 9), base = `http://127.0.0.1:${PORT}`;
const child = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: String(PORT), CRM_WORKER: "off" }, stdio: ["ignore", "ignore", "pipe"] });
child.stderr.on("data", (d) => process.stderr.write(d));
let fails = 0;
const check = async (name, fn) => { try { const note = await fn(); console.log(`ok   ${name}${note ? `  ${note}` : ""}`); } catch (e) { fails++; console.log(`FAIL ${name}: ${String(e.message || e).slice(0, 300)}`); } };
const call = async (path, body, headers = {}) => {
  const r = await fetch(base + path, body === undefined ? { headers } : { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, data: r.headers.get("content-type")?.includes("json") ? await r.json() : await r.text() };
};
const act = async (name, a = {}) => { const r = await call(`/api/a/${name}`, a); if (r.status !== 200) throw new Error(`${name} → ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
const want = (cond, message) => { if (!cond) throw new Error(message); };
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 500)); }
  await check("health", async () => want((await call("/health")).data === "ok", "not ok"));
  await check("page", async () => want((await call("/")).data.includes("<title>AI CRM</title>"), "no page"));
  await check("database", async () => { const d = await act("describe_schema"); want(d.stages.length >= 2, `${d.stages.length} stages`); return `${d.stages.length} stages`; });
  await check("status", async () => { const s = await act("status"); return `${s.counts.companies} companies, ${s.counts.open_deals} open deals, ${s.counts.connections} connections, schedule ${s.schedule ? "on" : "off"}`; });
  await check("brief, plan, pipeline", async () => { const [b, p, l] = await Promise.all([act("get_brief"), act("get_plan"), act("pipeline")]); return `${b.live.your3.length} for today, ${p.items.length} ranked, ${l.stages.length} stages`; });
  await check("spending", async () => { const { budget } = await act("spend"); return `$${budget.spent_month.toFixed(3)} this month, floor $${budget.floor_per_day.toFixed(2)} a day`; });
  await check("sign-ins", async () => { const { setup, apps } = await act("list_connections"); return `${apps.length} tools; TOKEN_KEY ${setup.vault ? "set" : "NOT set, so nothing can be connected"}; Google ${setup.google ? "ready" : "not set up"}`; });
  await check("busy", async () => { const b = (await call("/api/busy")).data; want(typeof b.busy === "boolean", "no answer"); return String(b.busy); });
  await check("questions in SQL are read-only", async () => {
    want((await call("/api/a/query", { sql: "UPDATE deals SET amount = 0" })).status === 400, "a write was not refused");
    want((await call("/api/a/query", { sql: "SELECT * FROM connections" })).status === 400, "the sign-ins are open");
    return `${(await act("query", { sql: "SELECT COUNT(*) AS n FROM deals" })).rows[0].n} deals`;
  });
  await check("a cross-site request is refused", async () => want((await call("/api/a/status", {}, { origin: "https://other.example" })).status === 403, "not refused"));
  await check("/mcp, /v1 and /in need their token", async () => {
    const s = [await call("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }), await call("/v1"), await call("/v1/status", {}), await call("/in/wrong", { email: "a@b.test" })].map((r) => r.status);
    want(s.join() === "401,401,401,404", s.join());
    return s.join(" ");
  });
  if (process.argv.includes("--paid")) await check("model call", async () => {
    const { chatJson } = await import("./lib/tools.mjs");
    const r = await chatJson({ system: 'JSON: {"ok":true}', prompt: "Say ok." });
    want(r.data.ok === true, JSON.stringify(r.data));
    return `$${r.usd.toFixed(5)}`;
  });
} finally { child.kill(); }
console.log(fails ? `SMOKE ${fails} FAILED` : "SMOKE ALL PASS");
process.exit(fails ? 1 : 0);
