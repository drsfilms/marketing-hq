// Pure helpers of the shared Worker. No Cloudflare imports, so plain `node --test` covers them.

const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

/** "*\/10", "8-19", "1,15" -> the set of numbers it stands for. Throws on anything else. */
export function field(text, [min, max]) {
  const out = new Set();
  for (const part of text.split(",")) {
    const m = part.match(/^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
    if (!m) throw new Error(`cron: cannot read "${part}"`);
    const [, a, b, step] = m;
    const from = a === undefined ? min : Number(a);
    const to = b !== undefined ? Number(b) : a === undefined || step ? max : from;
    if (from < min || to > max || from > to || step === "0") throw new Error(`cron: "${part}" is out of range`);
    for (let n = from; n <= to; n += Number(step || 1)) out.add(n);
  }
  return out;
}

export function parseCron(expression) {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron: "${expression}" needs 5 fields`);
  const [minute, hour, day, month, weekday] = parts.map((p, i) => field(p, RANGES[i]));
  if (weekday.has(7)) weekday.add(0);
  return { minute, hour, day, month, weekday, anyDay: parts[2] === "*", anyWeekday: parts[4] === "*" };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function local(time, timeZone) {
  const p = {};
  const format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", minute: "numeric", hour: "numeric", day: "numeric", month: "numeric", weekday: "short" });
  for (const { type, value } of format.formatToParts(time)) p[type] = value;
  return { minute: +p.minute, hour: +p.hour, day: +p.day, month: +p.month, weekday: WEEKDAYS.indexOf(p.weekday) };
}

/** Does this local-time cron expression fire in the minute of `time`? */
export function due(job, time) {
  const c = parseCron(job.cron);
  const t = local(time, job.timezone || "UTC");
  const day = c.anyDay || c.anyWeekday
    ? c.day.has(t.day) && c.weekday.has(t.weekday)
    : c.day.has(t.day) || c.weekday.has(t.weekday); // cron's own rule when both are set
  return c.minute.has(t.minute) && c.hour.has(t.hour) && c.month.has(t.month) && day;
}

/** A job with `needs` waits until one of these secrets is set. Before that it would only start the container for nothing. */
export const ready = (job, env) => !job.needs || job.needs.some((name) => env[name]);

/**
 * Cloudflare triggers know only UTC. So the Worker wakes at the needed minutes of every hour and `due` decides in
 * the job's own time zone, which keeps "7:00" at 7:00 through daylight saving.
 */
export function triggers(jobs) {
  const minutes = new Set();
  for (const job of jobs) {
    const wanted = parseCron(job.cron).minute;
    for (const month of [0, 6]) {
      for (let m = 0; m < 60; m++) if (wanted.has(local(Date.UTC(2026, month, 15, 12, m), job.timezone || "UTC").minute)) minutes.add(m);
    }
  }
  return minutes.size ? [`${[...minutes].sort((a, b) => a - b).join(",")} * * * *`] : [];
}

export const isPublic = (path, patterns = []) => patterns.some((p) => new RegExp(p).test(path));

/**
 * Whether another website sends this change through the browser of a person who is signed in: the login cookie goes along
 * with such a request. Browsers say where a request comes from, and a page cannot fake it. Terminals say nothing.
 */
export function fromElsewhere(request) {
  if (request.method === "GET" || request.method === "HEAD") return false;
  const site = request.headers.get("sec-fetch-site"), origin = request.headers.get("origin");
  if (site) return site !== "same-origin" && site !== "none";
  return Boolean(origin) && origin !== new URL(request.url).origin;
}

/**
 * The app's answer to a webhook if it comes within `ms`, else an empty answer with the status `late` while the request
 * goes on. For senders that wait only a few seconds, such as Slack, when the container has to start first.
 */
export async function inTime(answer, late, ctx, ms = 2500) {
  ctx.waitUntil(answer.catch((e) => console.error(`webhook: ${e.message}`)));
  let timer;
  const slow = new Promise((r) => { timer = setTimeout(r, ms); }).then(() => new Response(null, { status: late, headers: { "retry-after": "10" } }));
  return Promise.race([answer, slow]).finally(() => clearTimeout(timer));
}

/** The hosts whose requests leave through the Worker so it can add a key the container never sees. */
export const KEYED_HOSTS = ["api.monid.ai", "api.cloudflare.com", "api.venice.ai"];
export function credential(url, env) {
  if (url.protocol !== "https:") return undefined;
  if (url.hostname === "api.monid.ai") return env.MONID_API_KEY;
  // Making images and video only: this key must not read or change the Venice account.
  if (url.hostname === "api.venice.ai" && /^\/api\/v1\/(image|video)\//.test(url.pathname)) return env.VENICE_API_KEY;
  // Only the AI Gateway paths: this token must not reach the rest of the Cloudflare API.
  const ai = `/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/`;
  if (url.hostname === "api.cloudflare.com" && env.CLOUDFLARE_ACCOUNT_ID && (url.pathname.startsWith(`${ai}v1/`) || url.pathname === `${ai}run`)) return env.AI_GATEWAY_TOKEN;
  return undefined;
}

/** The headers of a request to a keyed host, with the key in them. */
export function withKey(url, from, env) {
  const headers = new Headers(from), key = credential(url, env)?.trim();
  if (key) headers.set("authorization", `Bearer ${key}`);
  return headers;
}

/** The app's way to its sandboxes, and a sandbox's way back to the app. Both names exist only inside the containers. */
export const SANDBOX_HOST = "sandbox.internal";
export const APP_HOST = "app.internal";

/** Where the container finds its R2 bucket (`files` in app.json). The name exists only inside the container. */
export const FILES_HOST = "files.internal";
export async function fileRequest(bucket, request) {
  const url = new URL(request.url), key = decodeURIComponent(url.pathname.slice(1));
  if (!key) return new Response("no file name", { status: 400 });
  // A large file in parts: POST ?uploads, PUT ?uploadId=&part=, then POST ?uploadId= with the list, or DELETE ?uploadId=.
  const uploadId = url.searchParams.get("uploadId");
  if (request.method === "POST" && url.searchParams.has("uploads")) {
    const upload = await bucket.createMultipartUpload(key, { httpMetadata: { contentType: request.headers.get("content-type") || "application/octet-stream" } });
    return Response.json({ uploadId: upload.uploadId });
  }
  if (uploadId) {
    const upload = bucket.resumeMultipartUpload(key, uploadId);
    if (request.method === "PUT") return Response.json({ etag: (await upload.uploadPart(Number(url.searchParams.get("part")), request.body)).etag });
    if (request.method === "POST") return Response.json({ size: (await upload.complete(await request.json())).size });
    if (request.method === "DELETE") { await upload.abort(); return new Response(null, { status: 204 }); }
  }
  if (request.method === "PUT") {
    await bucket.put(key, request.body, { httpMetadata: { contentType: request.headers.get("content-type") || "application/octet-stream" } });
    return new Response(null, { status: 204 });
  }
  if (request.method === "DELETE") {
    await bucket.delete(key);
    return new Response(null, { status: 204 });
  }
  if (request.method !== "GET") return new Response("not allowed", { status: 405 });
  const wanted = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") || "");
  const [, from, to] = wanted && (wanted[1] || wanted[2]) ? wanted : [];
  const range = from ? { offset: Number(from), ...(to && { length: Number(to) - Number(from) + 1 }) } : to ? { suffix: Number(to) } : undefined;
  let file;
  try {
    file = await bucket.get(key, range && { range });
  } catch (e) {
    if (range) return new Response(null, { status: 416 }); // past the end
    throw e;
  }
  if (!file) return new Response("no such file", { status: 404 });
  const headers = { "content-type": file.httpMetadata?.contentType || "application/octet-stream", "accept-ranges": "bytes", etag: file.httpEtag };
  if (!range) return new Response(file.body, { headers: { ...headers, "content-length": String(file.size) } });
  const offset = from ? Number(from) : Math.max(0, file.size - Number(to));
  const end = from && to ? Math.min(Number(to), file.size - 1) : file.size - 1;
  return new Response(file.body, { status: 206, headers: { ...headers, "content-length": String(end - offset + 1), "content-range": `bytes ${offset}-${end}/${file.size}` } });
}

/** What the container gets: the names in app.json's `env` and `vars`, plus what every app needs. Never the keys above. */
export function containerEnv(env, app) {
  const out = {
    PORT: String(app.port),
    HOSTNAME: "0.0.0.0",
    NODE_EXTRA_CA_CERTS: "/etc/cloudflare/certs/cloudflare-containers-ca.crt", // trusts the Worker's interception
  };
  if (app.files) out.FILES_URL = `http://${FILES_HOST}`;
  if (app.sandbox) out.SANDBOX_URL = `http://${SANDBOX_HOST}`;
  for (const name of ["CLOUDFLARE_ACCOUNT_ID", "AI_GATEWAY_ID", ...(app.env || []), ...Object.keys(app.vars || {})]) {
    if (typeof env[name] === "string" && env[name] !== "") out[name] = env[name];
  }
  return out;
}

/** Names in `required` that have no value yet. Without this an app with no database would run on a throw-away one. */
export const missing = (env, app) => (app.required || []).filter((name) => !env[name]);

/** Everything wrong with an app.json, as readable lines. */
export function problems(app) {
  const out = [];
  if (!/^[a-z][a-z0-9-]{0,50}$/.test(app.slug || "")) out.push("slug: lowercase letters, digits and dashes");
  if (!Number.isInteger(app.port)) out.push("port: a number");
  if (!app.health?.startsWith("/")) out.push("health: a path");
  if (app.busy && !app.busy.startsWith("/")) out.push("busy: a path");
  if (app.files !== undefined && typeof app.files !== "boolean") out.push("files: true or false");
  if (app.sandbox !== undefined && !/^(lite|basic|standard-[1-4])$/.test(app.sandbox)) out.push("sandbox: the size of a sandbox, lite, basic or standard-1 to standard-4");
  for (const p of app.publicPaths || []) {
    try { new RegExp(p); } catch { out.push(`publicPaths: "${p}" is not a regular expression`); }
    if (!p.startsWith("^/")) out.push(`publicPaths: "${p}" must start with ^/`);
  }
  for (const [p, late] of Object.entries(app.webhooks || {})) {
    try { new RegExp(p); } catch { out.push(`webhooks: "${p}" is not a regular expression`); }
    if (!p.startsWith("^/")) out.push(`webhooks: "${p}" must start with ^/`);
    if (late !== 200 && late !== 503) out.push(`webhooks: "${p}" needs 200 or 503, the answer while the app is still starting`);
  }
  for (const secret of ["MONID_API_KEY", "AI_GATEWAY_TOKEN", "VENICE_API_KEY", "CLOUDFLARE_API_TOKEN"]) {
    if (app.env?.includes(secret)) out.push(`env: ${secret} stays in the Worker, do not pass it to the container`);
    if (app.vars && secret in app.vars) out.push(`vars: ${secret} is a secret, set it with \`secret\``);
  }
  for (const [name, value] of Object.entries(app.vars || {})) if (typeof value !== "string") out.push(`vars: ${name} needs quotes, the container only gets texts: "${name}": ${JSON.stringify(String(value))}`);
  for (const name of app.required || []) if (!app.env?.includes(name)) out.push(`required: ${name} is not listed in env`);
  const names = new Set();
  for (const job of app.jobs || []) {
    if (!/^[a-z0-9-]+$/.test(job.name || "")) out.push(`jobs: "${job.name}" needs a name of lowercase letters, digits and dashes`);
    if (names.has(job.name)) out.push(`jobs: two are called "${job.name}"`);
    names.add(job.name);
    if (!job.command) out.push(`jobs.${job.name}: command is missing`);
    if (!(job.timeoutSeconds > 0)) out.push(`jobs.${job.name}: timeoutSeconds is missing`);
    if (job.needs && !(Array.isArray(job.needs) && job.needs.length)) out.push(`jobs.${job.name}: needs is a list of names from env`);
    else for (const name of job.needs || []) if (!app.env?.includes(name)) out.push(`jobs.${job.name}: needs ${name}, which is not listed in env`);
    try { due(job, Date.now()); } catch (e) { out.push(`jobs.${job.name}: ${e.message}`); }
  }
  return out;
}
