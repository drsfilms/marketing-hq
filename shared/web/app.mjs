#!/usr/bin/env node
// Runs and ships one web app on the shared base: one Worker, one container, Monid and AI Gateway.
//
//   node app.mjs prepare <app dir>                 copy the shared client into packages/client (before npm install)
//   node app.mjs test    <app dir>                 install, test and typecheck a copy of the app in a temp folder
//   node app.mjs dev     <app dir>                 Worker + container on this machine (needs Docker)
//   node app.mjs deploy  <app dir> [--dry-run]     put it on Cloudflare; extra flags go to wrangler
//   node app.mjs secret  <app dir> <NAME>          store a Worker secret; reads the value from stdin
//   node app.mjs call    <url> [METHOD] [json]     call a deployed app from the terminal
//
// <app dir> holds the app's Dockerfile and app.json. Everything generated goes to <app dir>/.cloudflare.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { problems, triggers } from "./worker/lib.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WRANGLER = "wrangler@4.177.0"; // 4.136 or later: the container scheduling policy below needs it
const NOTE = "Copied from shared/web by app.mjs. Edit it there.\n";

export function prepare(dir) {
  const to = join(dir, "packages/client");
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  for (const f of ["package.json", "index.js", "index.d.ts", "steps.js", "steps.d.ts", "seo.js", "seo.d.ts", "google.js", "google.d.ts", "google-ads.js", "google-ads.d.ts", "meta-ads.js", "meta-ads.d.ts", "hubspot.js", "hubspot.d.ts", "files.js", "files.d.ts", "sandbox.js", "sandbox.d.ts", "venice.js", "images.js", "images.d.ts", "video.js", "video.d.ts", "writing.js", "writing.d.ts"]) cpSync(join(HERE, "client", f), join(to, f));
  writeFileSync(join(to, "models.json"), JSON.stringify(models(), null, 2) + "\n");
  writeFileSync(join(to, "writing.json"), JSON.stringify(writing(), null, 2) + "\n");
  writeFileSync(join(to, "README.md"), NOTE);
}

/** The nearest `name` from a folder upwards: [its path, its content], or nothing. */
function nearest(name, from) {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const file = join(dir, name);
    if (existsSync(file)) return [file, JSON.parse(readFileSync(file, "utf8"))];
    if (dirname(dir) === dir) return [];
  }
}

/** shared/writing.json with the project's marketing-writing.json added to it, as shared/writing.py does. */
export function writing(from = process.cwd()) {
  const all = JSON.parse(readFileSync(join(HERE, "../writing.json"), "utf8"));
  const [file, own = {}] = nearest("marketing-writing.json", from);
  const wrong = Object.keys(own).filter((k) => !["about", "writer", "reader", "models", "rules", "kinds", "find", "allow", "strict"].includes(k)).map((k) => `unknown field ${k}`);
  for (const k of ["rules", "find", "allow"]) all[k] = [...(all[k] || []), ...(own[k] || [])];
  for (const [kind, lines] of Object.entries(own.kinds || {})) all.kinds[kind] = [...(all.kinds[kind] || []), ...lines];
  Object.assign(all.models, own.models);
  if (own.strict) all.strict = true;
  for (const k of ["writer", "reader"]) {
    all[k] = own[k] || all[k];
    wrong.push(...all[k].filter((m) => !all.models[m]).map((m) => `unknown ${k} ${m}`));
  }
  wrong.push(...all.find.filter((f) => !f.id || !f.why || !f.match || !["block", "fix", "look"].includes(f.level)).map((f) => `a "find" needs id, why, match and a level (${f.id})`));
  if (wrong.length) throw new Error(`${file}: ${wrong.join("; ")}`);
  return all;
}

/** shared/models.json with the nearest marketing-models.json, from the current folder upwards, laid over it. */
export function models(from = process.cwd()) {
  const all = JSON.parse(readFileSync(join(HERE, "../models.json"), "utf8"));
  let dir = resolve(from);
  while (!existsSync(join(dir, "marketing-models.json"))) {
    if (dirname(dir) === dir) return all;
    dir = dirname(dir);
  }
  const { steps = {}, models: more = {}, ...rest } = JSON.parse(readFileSync(join(dir, "marketing-models.json"), "utf8"));
  Object.assign(all, rest);
  for (const [name, part] of Object.entries(more)) all.models[name] = { ...all.models[name], ...part };
  for (const [name, part] of Object.entries(steps)) {
    const old = { ...all.steps[name] };
    if (part.model) delete old.resolution; // the old model's resolution may not exist on the new one
    all.steps[name] = { ...old, ...part };
  }
  const wrong = [
    ...Object.entries(all.steps).filter(([, s]) => !all.models[s.model]).map(([n, s]) => `step ${n}: unknown model ${s.model}`),
    ...Object.entries(all.models).filter(([, m]) => m.fallback && !all.models[m.fallback]).map(([n, m]) => `model ${n}: unknown fallback ${m.fallback}`),
  ];
  if (wrong.length) throw new Error(`${join(dir, "marketing-models.json")}: ${wrong.join("; ")}`);
  return all;
}

export function readApp(dir) {
  const file = join(dir, "app.json");
  if (!existsSync(file)) throw new Error(`no app.json in ${dir}`);
  const app = JSON.parse(readFileSync(file, "utf8"));
  const wrong = problems(app);
  if (wrong.length) throw new Error(`app.json:\n  ${wrong.join("\n  ")}`);
  return app;
}

/** The wrangler.jsonc of an app. `dev` adds a pretend sign-in, which never reaches a deploy. */
export function wranglerConfig(app, { dev = false, account = process.env.CLOUDFLARE_ACCOUNT_ID } = {}) {
  return {
    name: app.slug,
    main: "worker/index.js",
    compatibility_date: "2026-12-01",
    preview_urls: false,
    observability: { enabled: true },
    vars: {
      ...(account && { CLOUDFLARE_ACCOUNT_ID: account }),
      ...app.vars,
    },
    durable_objects: { bindings: [{ name: "APP", class_name: "AppContainer" }, ...(app.sandbox ? [{ name: "SANDBOX", class_name: "Sandbox" }] : [])] },
    exports: Object.fromEntries(["AppContainer", ...(app.sandbox ? ["Sandbox"] : [])].map((name) => [name, { type: "durable-object", storage: "sqlite" }])),
    // No name: wrangler makes the bucket at the first deploy and keeps it for the later ones.
    ...(app.files && { r2_buckets: [{ binding: "FILES" }] }),
    containers: [{
      class_name: "AppContainer",
      scheduling_policy: "durable_object",
      images: { app: { dockerfile: "../Dockerfile", build_context: ".." } },
    }, ...(app.sandbox ? [{
      class_name: "Sandbox",
      scheduling_policy: "durable_object",
      images: { sandbox: { dockerfile: "../sandbox/Dockerfile", build_context: "../sandbox" } },
    }] : [])],
    triggers: { crons: triggers(app.jobs || []) },
    ...(dev && { access: { dev: { aud: "local", identity: { email: process.env.DEV_EMAIL || "you@example.com" } } } }),
  };
}

export function generate(dir, options) {
  const app = readApp(dir);
  const out = join(dir, ".cloudflare");
  rmSync(join(out, "worker"), { recursive: true, force: true });
  mkdirSync(join(out, "worker"), { recursive: true });
  for (const f of ["index.js", "runner.js", "sandbox.js", "lib.js"]) cpSync(join(HERE, "worker", f), join(out, "worker", f));
  writeFileSync(join(out, "worker/app.json"), JSON.stringify(app, null, 2));
  writeFileSync(join(out, "wrangler.json"), JSON.stringify(wranglerConfig(app, options), null, 2));
  return out;
}

const wrangler = (cwd, args) => {
  const r = spawnSync("npx", ["--yes", WRANGLER, ...args], { cwd, stdio: "inherit" });
  return r.status ?? 1;
};

function test(dir) {
  const copy = mkdtempSync(join(tmpdir(), "app-test-"));
  try {
    const skip = new Set(["node_modules", ".next", ".next-dev", ".cloudflare", ".data", ".git"]);
    cpSync(dir, copy, { recursive: true, filter: (src) => src === dir || (!skip.has(basename(src)) && !basename(src).startsWith(".env")) });
    prepare(copy);
    for (const args of [["ci", "--no-audit", "--no-fund"], ["test"], ["run", "typecheck", "--if-present"]]) {
      const status = spawnSync("npm", args, { cwd: copy, stdio: "inherit" }).status ?? 1;
      if (status) return status;
    }
    return 0;
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

async function call([url, ...rest]) {
  const [method, body] = /^[A-Z]+$/.test(rest[0] || "") ? rest : [rest[0] ? "POST" : "GET", rest[0]];
  const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = process.env;
  const res = await fetch(url, {
    method, body, redirect: "manual",
    headers: { ...(body && { "content-type": "application/json" }), ...(id && secret && { "cf-access-client-id": id, "cf-access-client-secret": secret }) },
  });
  if (res.status >= 300 && res.status < 400) {
    console.error("Cloudflare Access asked for a sign-in. Set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET to a service token the app allows.");
    return 1;
  }
  process.stdout.write(Buffer.from(await res.arrayBuffer()));
  if (!res.ok) console.error(`\nHTTP ${res.status}`);
  return res.ok ? 0 : 1;
}

async function main([command, target, ...rest]) {
  if (!command || !target) {
    console.error(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 13).join("\n").replaceAll("//", ""));
    return 2;
  }
  if (command === "call") return call([target, ...rest]);
  const dir = resolve(target);
  readApp(dir);
  if (command === "prepare") return prepare(dir), 0;
  if (command === "test") return test(dir);
  if (command === "dev") {
    prepare(dir);
    return wrangler(generate(dir, { dev: true }), ["dev", ...rest]);
  }
  if (command === "deploy") {
    prepare(dir);
    return wrangler(generate(dir), ["deploy", ...rest]);
  }
  if (command === "secret" && rest[0]) return wrangler(generate(dir), ["secret", "put", ...rest]);
  console.error(`unknown command: ${command}`);
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
