#!/usr/bin/env node
"use strict";

// attach-source.js — attach the HTML a creative was rendered from, so the library's
// editor can edit it at the source and re-render all 3 sizes (src/editor.js).
//
// Relative assets (../assets/logo-white.svg, local PNGs) are inlined as data URIs:
// the cloud renders from a bare string and has no run folder to resolve them in.
// Google Fonts links stay as-is (the renderer has network).
//
// Usage:
//   node bin/attach-source.js <creativeId> <path/to/index.html>   # one creative
//   node bin/attach-source.js --backfill [--dry]                  # every library creative
//                                                                   whose meta.run_folder has an index.html
// --backfill skips creatives that already have meta.source_key.

const fs = require("fs");
const path = require("path");
const os = require("os");

const APP_URL = require("./_app").appUrl();
// meta.run_folder is relative to the folder your creative pipeline writes into
// (e.g. "outputs/2026-01-05_run1/…"). Set AGENTS_ROOT to that folder; default =
// the current directory. Avoid ~/Documents if the pipeline runs under launchd
// (macOS privacy rules block it there).
const AGENTS_ROOT = process.env.AGENTS_ROOT || process.cwd();

const MIME = { ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf" };

function inlineAssets(file) {
  const dir = path.dirname(file);
  let html = fs.readFileSync(file, "utf8");
  const missing = [];
  // src="…", href="…" and url(…) that point at local files.
  const swap = (ref) => {
    if (/^(data:|https?:|#|\/\/)/i.test(ref)) return null;
    const p = path.resolve(dir, ref.split(/[?#]/)[0]);
    const mime = MIME[path.extname(p).toLowerCase()];
    if (!mime) return null;
    if (!fs.existsSync(p)) { missing.push(ref); return null; }
    return `data:${mime};base64,${fs.readFileSync(p).toString("base64")}`;
  };
  html = html.replace(/\b(src|href)=(["'])([^"']+)\2/g, (m, attr, q, ref) => {
    const d = swap(ref);
    return d ? `${attr}=${q}${d}${q}` : m;
  });
  html = html.replace(/url\((["']?)([^)"']+)\1\)/g, (m, q, ref) => {
    const d = swap(ref);
    return d ? `url(${q}${d}${q})` : m;
  });
  return { html, missing };
}

const {call}=require("./_app");

function attach(id, file, dry) {
  const { html, missing } = inlineAssets(file);
  if (missing.length) console.warn(`  ! #${id}: missing assets ${missing.join(", ")}`);
  if (dry) return console.log(`  would attach #${id} ← ${file} (${(html.length / 1024).toFixed(0)} KB)`);
  const r = call("PUT", `/api/creatives/${id}/source`, { html });
  console.log(`  ✓ #${id} ← ${path.relative(AGENTS_ROOT, file)} → ${r.source_key}`);
}

function main() {
  const argv = process.argv.slice(2);
  const dry = argv.includes("--dry");
  if (argv.includes("--backfill")) {
    const { creatives } = call("GET", "/api/creatives?limit=1000");
    let n = 0;
    for (const c of creatives) {
      const m = c.meta || {};
      if (m.source_key || !m.run_folder) continue;
      const file = path.join(AGENTS_ROOT, m.run_folder, "index.html");
      if (!fs.existsSync(file)) continue;
      attach(c.id, file, dry);
      n++;
    }
    console.log(`${dry ? "would attach" : "attached"} ${n} source file(s)`);
    return;
  }
  const [id, file] = argv.filter((a) => !a.startsWith("--"));
  if (!id || !file) {
    console.error("usage: attach-source.js <creativeId> <index.html> | --backfill [--dry]");
    process.exit(2);
  }
  attach(id, path.resolve(file), dry);
}

if (require.main === module) main();
module.exports = { inlineAssets };
