// Offline: node --test. The container is a fake; `app.mjs dev` runs the real one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { containerEnv, credential, due, fromElsewhere, inTime, isPublic, parseCron, problems, ready, triggers, withKey } from "./lib.js";
import { Runner } from "./runner.js";
import { SandboxRunner } from "./sandbox.js";

test("cron runs at local time through daylight saving", () => {
  const job = { cron: "0 7 * * *", timezone: "America/Denver" };
  assert.ok(due(job, Date.UTC(2026, 0, 15, 14, 0))); // MST
  assert.ok(due(job, Date.UTC(2026, 6, 15, 13, 0))); // MDT
  assert.ok(!due(job, Date.UTC(2026, 6, 15, 14, 0)));
  assert.ok(!due(job, Date.UTC(2026, 0, 15, 14, 1)));
  const weekdays = { cron: "15 8-19 * * 1-5", timezone: "America/New_York" };
  assert.ok(due(weekdays, Date.UTC(2026, 6, 13, 12, 15))); // Monday
  assert.ok(!due(weekdays, Date.UTC(2026, 6, 12, 12, 15))); // Sunday
  assert.ok(due({ cron: "0 5 * * 7" }, Date.UTC(2026, 6, 12, 5, 0)));
  assert.ok(due({ cron: "0 0 1 * 1" }, Date.UTC(2026, 6, 13)) && due({ cron: "0 0 1 * 1" }, Date.UTC(2026, 6, 1)));
});

test("a job with needs waits for one of its secrets", () => {
  assert.equal(ready({}, {}), true);
  assert.equal(ready({ needs: ["A", "B"] }, {}), false);
  assert.equal(ready({ needs: ["A", "B"] }, { B: "x" }), true);
  const app = (needs) => ({ slug: "x", name: "X", port: 3000, health: "/health", env: ["A"], jobs: [{ name: "j", command: "true", cron: "0 7 * * *", timeoutSeconds: 60, needs }] });
  const about = (needs) => problems(app(needs)).filter((p) => p.includes("needs"));
  assert.deepEqual(about(["A"]), []);
  assert.deepEqual(about(["B"]), ["jobs.j: needs B, which is not listed in env"]);
  assert.equal(about([]).length, 1);
  assert.equal(about("A").length, 1);
});

test("triggers cover every job's minute, also in half-hour time zones", () => {
  assert.deepEqual(triggers([]), []);
  assert.deepEqual(triggers([{ cron: "0 7 * * *", timezone: "America/Denver" }, { cron: "15 8-19 * * 1-5" }]), ["0,15 * * * *"]);
  assert.deepEqual(triggers([{ cron: "0 7 * * *", timezone: "Asia/Kolkata" }]), ["30 * * * *"]);
  assert.deepEqual([...parseCron("*/20 1,2-3 * * *").minute], [0, 20, 40]);
  for (const bad of ["* * * *", "60 * * * *", "a * * * *", "*/0 * * * *", "5-1 * * * *"]) assert.throws(() => parseCron(bad), /cron/);
});

test("only listed paths are public", () => {
  assert.ok(isPublic("/v1/x", ["^/v1(/.*)?$"]));
  assert.ok(!isPublic("/api/v1/x", ["^/v1(/.*)?$"]) && !isPublic("/", undefined));
});

test("a change that another website sends is refused, a person's own page and a terminal are not", () => {
  const ask = (method, headers = {}) => fromElsewhere(new Request("https://app.test/api/x", { method, headers }));
  for (const site of ["cross-site", "same-site"]) assert.ok(ask("POST", { "sec-fetch-site": site }) && ask("DELETE", { "sec-fetch-site": site }));
  assert.ok(ask("POST", { origin: "https://evil.test" }) && ask("POST", { origin: "null" }));
  for (const site of ["same-origin", "none"]) assert.ok(!ask("POST", { "sec-fetch-site": site }));
  assert.ok(!ask("POST") && !ask("PUT", { origin: "https://app.test" }) && !ask("GET", { "sec-fetch-site": "cross-site" }));
});

test("a webhook gets an answer in time, and the request goes on when the app is slow", async () => {
  const kept = [], ctx = { waitUntil: (p) => kept.push(p) };
  assert.equal(await (await inTime(Promise.resolve(new Response("ok")), 503, ctx, 50)).text(), "ok");
  let done;
  const slow = new Promise((r) => { done = r; });
  assert.equal((await inTime(slow, 503, ctx, 5)).status, 503);
  assert.equal((await inTime(slow, 200, ctx, 5)).status, 200);
  done(new Response("late"));
  assert.equal(await (await kept[1]).text(), "late");
  await assert.rejects(inTime(Promise.reject(new Error("down")), 503, ctx, 50), /down/);
  await kept.at(-1); // a failure is logged, never unhandled
  const app = { slug: "a", port: 1, health: "/h" };
  assert.deepEqual(problems({ ...app, webhooks: { "^/slack/events$": 503, "^/slack/actions$": 200 } }), []);
  assert.match(problems({ ...app, webhooks: { "/x": 404 } }).join(), /must start with.*200 or 503/);
});

test("each key goes to its own host and path only", () => {
  const env = { MONID_API_KEY: "m", AI_GATEWAY_TOKEN: "a", VENICE_API_KEY: "v", CLOUDFLARE_ACCOUNT_ID: "acc" };
  const key = (u) => credential(new URL(u), env);
  assert.equal(key("https://api.monid.ai/v1/run"), "m");
  assert.equal(key("http://api.monid.ai/v1/run"), undefined);
  assert.equal(key("https://api.monid.ai.evil.com/v1/run"), undefined);
  assert.equal(key("https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/messages"), "a");
  assert.equal(key("https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/../../workers/scripts"), undefined);
  assert.equal(key("https://api.cloudflare.com/client/v4/accounts/acc/ai/run"), "a");
  assert.equal(key("https://api.cloudflare.com/client/v4/accounts/acc/ai/run/../models"), undefined);
  assert.equal(key("https://api.cloudflare.com/client/v4/accounts/other/ai/v1/messages"), undefined);
  assert.equal(key("https://api.venice.ai/api/v1/image/multi-edit"), "v");
  assert.equal(key("https://api.venice.ai/api/v1/image/../api_keys"), undefined);
  assert.equal(key("https://api.venice.ai/api/v1/api_keys"), undefined);
  const to = withKey(new URL("https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/responses"), { authorization: "Bearer none", accept: "x" }, env);
  assert.deepEqual([...to], [["accept", "x"], ["authorization", "Bearer a"]]);
});

test("the container never gets the keys", () => {
  const env = containerEnv({ MONID_API_KEY: "m", DATABASE_URL: "d", OTHER: "o" }, { port: 3000, env: ["DATABASE_URL", "MISSING"] });
  assert.deepEqual(Object.keys(env).sort(), ["DATABASE_URL", "HOSTNAME", "NODE_EXTRA_CA_CERTS", "PORT"]);
  assert.match(problems({ slug: "a", port: 1, health: "/h", env: ["MONID_API_KEY"] }).join(), /stays in the Worker/);
  assert.match(problems({ slug: "a", port: 1, health: "/h", vars: { MONID_API_KEY: "m" } }).join(), /is a secret/);
  assert.match(problems({ slug: "a", port: 1, health: "/h", vars: { DAILY_LIMIT_USD: 1, ON: true } }).join(), /DAILY_LIMIT_USD": "1".*ON": "true"/);
  assert.equal(containerEnv({ DAILY_LIMIT_USD: "3" }, { port: 3000, vars: { DAILY_LIMIT_USD: "3" } }).DAILY_LIMIT_USD, "3");
});

// --- the container's life, with a fake container and a fake clock ---

const APP = { slug: "x", port: 3000, health: "/health", busy: "/api/busy", jobs: [{ name: "daily", command: "node cron.mjs", timeoutSeconds: 60, retries: 1 }] };
function world({ app = APP, broken = false, env = {} } = {}) {
  const w = { log: [], busy: false, exits: {}, data: new Map(), alarmAt: null };
  const container = {
    running: false, images: { app: "image-1" },
    async interceptOutboundHttps(host) { w.log.push(`intercept ${host}`); },
    async setInactivityTimeout() {},
    start(o) { w.started = o; w.log.push("start"); container.running = true; w.exits = {}; },
    signal() { w.log.push("signal"); container.running = false; },
    async monitor() {},
    async destroy() { w.log.push("destroy"); container.running = false; },
    getTcpPort: () => ({
      async fetch(url, init) {
        const { pathname } = new URL(url);
        if (broken) throw new Error("refused");
        if (pathname === "/health") return new Response("ok");
        if (pathname === "/api/busy") return Response.json({ busy: w.busy });
        w.last = init;
        return new Response(`page ${pathname}`);
      },
    }),
    async exec([, , , , name, , command]) {
      if (command) { w.log.push(`run ${name}`); return {}; }
      return { output: async () => ({ stdout: new TextEncoder().encode(w.exits[name] ?? "") }) };
    },
  };
  const storage = {
    get: async (k) => w.data.get(k),
    put: async (k, v) => { for (const [a, b] of typeof k === "string" ? [[k, v]] : Object.entries(k)) w.data.set(a, b); },
    delete: async (k) => w.data.delete(k),
    list: async ({ prefix }) => new Map([...w.data].filter(([k]) => k.startsWith(prefix))),
    getAlarm: async () => w.alarmAt,
    setAlarm: async (t) => { w.alarmAt = t; },
  };
  w.container = container;
  w.ctx = { container, storage, exports: { Outbound: {} }, blockConcurrencyWhile: (f) => f() };
  w.runner = (a = app, e = env) => (w.r = new Runner(w.ctx, e, a, async () => {}));
  w.runner();
  w.alarm = async () => { w.alarmAt = null; await w.r.alarm(); };
  return w;
}
const visit = (w, path = "/p?q=1") => w.r.fetch(new Request(`https://x.example.com${path}`, { headers: { expect: "100-continue" } }));
const quiet = async (f) => {
  const keep = { ...console };
  console.error = console.log = console.warn = () => {};
  try { return await f(); } finally { Object.assign(console, keep); }
};

test("two first visits start one container, keys are intercepted before it starts", async () => {
  const w = world();
  const [a] = await Promise.all([visit(w), visit(w)]);
  assert.equal(await a.text(), "page /p");
  assert.deepEqual(w.log, ["intercept api.monid.ai", "intercept api.cloudflare.com", "intercept api.venice.ai", "start"]);
  assert.equal(w.last.headers.get("x-forwarded-host"), "x.example.com");
  assert.equal(w.last.headers.get("expect"), null); // the container's port refuses it
  assert.equal(w.started.instance, "basic");
});

test("an idle app is left to sleep, a busy one is kept up and restarted if it dies", async () => {
  const w = world();
  await visit(w);
  assert.ok(w.alarmAt);
  await w.alarm();
  assert.equal(w.alarmAt, null);
  w.busy = true;
  await visit(w);
  await w.alarm();
  assert.ok(w.alarmAt);
  w.container.running = false;
  await w.alarm();
  assert.equal(w.log.filter((l) => l === "start").length, 2);
  w.busy = false;
  await w.alarm();
  assert.equal(w.alarmAt, null);
  w.container.running = false;
  await w.alarm();
  assert.equal(w.log.filter((l) => l === "start").length, 2);
});

test("a new image waits for running work, then replaces the container", async () => {
  const w = world();
  await visit(w);
  w.container.images.app = "image-2";
  w.busy = true;
  await visit(w);
  assert.ok(!w.log.includes("signal"));
  w.busy = false;
  await visit(w);
  assert.equal(w.log.at(-1), "start");
  assert.ok(w.log.includes("signal"));
});

test("a job runs once, is followed until it ends, and is retried once when it fails or is lost", async () => {
  await quiet(async () => {
    const w = world();
    const runs = () => w.log.filter((l) => l === "run daily").length;
    await w.r.schedule(["daily"]);
    await w.alarm();
    assert.equal(runs(), 1);
    await w.r.schedule(["daily"]); // still running: skipped
    await w.alarm();
    assert.equal(runs(), 1);
    w.exits.daily = "0\ndone";
    await w.alarm();
    assert.equal(w.alarmAt, null);

    await w.r.schedule(["daily"]);
    w.exits = {};
    await w.alarm();
    w.container.running = false; // the container died with the job in it
    await w.alarm();
    assert.equal(runs(), 3);
    w.exits.daily = "1\nboom";
    await w.alarm();
    assert.equal(runs(), 3); // one retry only
    assert.equal(w.alarmAt, null);
  });
});

test("an app that cannot start answers 503 and is not restarted for ever", async () => {
  await quiet(async () => {
    const w = world({ broken: true });
    let now = Date.now();
    const real = Date.now;
    Date.now = () => (now += 5000);
    try {
      assert.equal((await visit(w)).status, 503);
      await w.r.schedule(["daily"]);
      let alarms = 0;
      while (w.alarmAt !== null && alarms < 20) { alarms++; await w.alarm(); }
      assert.equal(alarms, 5);
      assert.equal([...w.data.keys()].filter((k) => k.startsWith("job:")).length, 0);
    } finally { Date.now = real; }
  });
});

test("a missing required secret is named instead of starting without it", async () => {
  const w = world({ app: { ...APP, env: ["DATABASE_URL"], required: ["DATABASE_URL"] } });
  const r = await w.r.fetch(new Request("https://x.example/"));
  assert.equal(r.status, 503);
  assert.match(await r.text(), /DATABASE_URL/);
  assert.ok(!w.log.includes("start"));
});

test("a sandbox starts once, runs commands, ends at its time and then says it is gone", async () => {
  const log = [], data = new Map();
  let alarm = null;
  const done = (stdout = "", code = 0) => ({ exitCode: Promise.resolve(code), stdout: new Response(stdout).body, output: async () => ({ stdout: new TextEncoder().encode(stdout), stderr: new Uint8Array(), exitCode: code }) });
  const container = {
    running: false, images: { sandbox: "image-s" },
    async interceptOutboundHttp(host, to) { log.push(`intercept ${host}`, to); },
    async setInactivityTimeout(ms) { log.push(ms); },
    start(o) { log.push(o); container.running = true; },
    async destroy() { container.running = false; },
    async exec(cmd, o) {
      if (cmd[0] === "test") return done("", cmd[2] === "/there" ? 0 : 1);
      if (cmd[0] === "cat") return done("content");
      log.push(cmd, o);
      return done("out");
    },
  };
  const storage = { get: async (k) => data.get(k), put: async (k, v) => data.set(k, v), deleteAll: async () => data.clear(), setAlarm: async (t) => { alarm = t; }, deleteAlarm: async () => { alarm = null; } };
  const s = new SandboxRunner({ container, storage, exports: { FromSandbox: ({ props }) => props, Files: "files" } }, { slug: "x", sandbox: "standard-1" }, async () => {});
  const ask = (action, body, method = "POST") => s.fetch("run-1", new Request(`http://sandbox.internal/run-1/${action}`, { method, body: body && JSON.stringify(body) }));
  assert.equal((await ask("exec", { command: "ls", timeout: 5 })).status, 410);
  assert.deepEqual(await (await ask("open", { minutes: 10 })).json(), { fresh: true });
  assert.deepEqual(log.slice(0, 2), ["intercept app.internal", { name: "run-1" }]);
  assert.ok(!log.includes("intercept files.internal"));
  assert.equal(log[2].instance, "standard-1");
  assert.ok(alarm > Date.now() + 9 * 60_000);
  assert.deepEqual(await (await ask("open", { minutes: 10 })).json(), { fresh: false });
  assert.deepEqual(await (await ask("exec", { command: "ls", timeout: 5, env: { A: "1" } })).json(), { exit: 0, stdout: "out", stderr: "" });
  assert.deepEqual(log.at(-2), ["timeout", "-k", "5", "5", "bash", "-c", "ls"]);
  assert.deepEqual(log.at(-1).env, { A: "1" });
  assert.equal(await (await ask("file?path=/there", null, "GET")).text(), "content");
  assert.equal((await ask("file?path=/gone", null, "GET")).status, 404);
  await s.alarm();
  assert.equal(alarm, null);
  assert.equal((await ask("exec", { command: "ls", timeout: 5 })).status, 410);
});
