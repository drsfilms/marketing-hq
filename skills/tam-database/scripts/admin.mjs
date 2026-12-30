#!/usr/bin/env node
// Runs one of the app's admin commands in the deployed app and prints its output as it comes.
//
//   node admin.mjs https://<app> admin stats
//   node admin.mjs https://<app> import --file ~/Downloads/tam.csv --as-of 2026-01-31      (the file is sent first)
//
// Environment: ADMIN_KEY, the app's secret, and CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, a service token that
// Cloudflare Access lets into the app.
import { openAsBlob } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";

const [url, script, ...args] = process.argv.slice(2);
const { ADMIN_KEY, CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = process.env;
const fail = (message) => { console.error(message); process.exit(1); };
if (!url || !script) fail("usage: node admin.mjs https://<app> <admin|import|enrich|crm|openers|factors|audiences|trial|instagram|saas-revenue> [arguments]");
if (!ADMIN_KEY) fail("Set ADMIN_KEY to the app's admin key.");

const headers = { "x-admin-key": ADMIN_KEY, ...(id && secret && { "cf-access-client-id": id, "cf-access-client-secret": secret }) };
async function api(path, options = {}) {
  const res = await fetch(new URL(path, url), { ...options, headers: { ...headers, ...options.headers }, redirect: "manual" });
  if (res.status >= 300 && res.status < 400) fail("Cloudflare Access asked for a sign-in. Set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET to a service token the app allows.");
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = null; }
  if (!res.ok || !body) throw Object.assign(new Error(body?.error ?? `HTTP ${res.status}: ${text.slice(0, 300)}`), { status: res.status });
  return body;
}

try {
  for (let i = 0; i < args.length; i++) {
    const inline = args[i].startsWith("--file=");
    if (!inline && args[i] !== "--file") continue;
    const local = (inline ? args[i].slice(7) : args[i + 1] ?? "").replace(/^~(?=\/)/, homedir());
    const { path, bytes } = await api(`/api/admin/file?name=${encodeURIComponent(basename(local))}`, { method: "POST", body: await openAsBlob(local), headers: { "content-type": "application/octet-stream" } });
    console.error(`Sent ${basename(local)} (${bytes} bytes).`);
    if (inline) args[i] = `--file=${path}`; else args[++i] = path;
  }
  let run = await api("/api/admin/run", { method: "POST", body: JSON.stringify({ script, args }), headers: { "content-type": "application/json" } });
  process.stdout.write(run.output);
  for (let misses = 0; !run.done;) {
    try {
      run = await api(`/api/admin/run?id=${run.id}&from=${run.next}`);
      process.stdout.write(run.output);
      misses = 0;
    } catch (e) {
      if ((e.status && e.status < 500) || ++misses > 5) throw e; // asking again is safe: it starts nothing
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  process.exitCode = run.code ?? 1;
} catch (e) {
  fail(e.message);
}
