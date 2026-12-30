// Upload local images (product photos, references, a flat ad to split) to the app; prints their keys.
//   APP_URL=https://<your app> node scripts/upload.mjs <img> [img …]
// Behind Cloudflare Access, also set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET (a service token).
// Then: generate with "refs": ["<key1>", "<key2>"], or split with "source": "<key>".
import { readFileSync } from "node:fs";

const files = process.argv.slice(2);
if (!files.length) { console.error("usage: node scripts/upload.mjs <image> [image …]"); process.exit(1); }
const app = (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = process.env;
const keys = [];
for (const f of files) {
  const r = await fetch(`${app}/api/upload`, { method: "POST", body: readFileSync(f), redirect: "manual", headers: id && secret ? { "cf-access-client-id": id, "cf-access-client-secret": secret } : {} });
  if (!r.ok) { console.error(`${f}: ${r.status} ${r.status >= 300 && r.status < 400 ? "the app wants a login: set the service token" : await r.text()}`); process.exit(1); }
  const img = await r.json();
  keys.push(img.key);
  console.log(`${f} → ${img.key} (${img.w}x${img.h})`);
}
console.log(`refs: ${keys.join(",")}`);
