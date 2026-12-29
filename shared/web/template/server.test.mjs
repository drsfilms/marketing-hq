import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { background, server } from "./server.mjs";

let base;
before(() => new Promise((ready) => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; ready(); })));
after(() => server.close());
const get = async (path, headers) => (await fetch(base + path, { headers })).json();

test("health, and the signed-in email", async () => {
  assert.deepEqual(await get("/api/health"), { ok: true });
  assert.deepEqual(await get("/api/me", { "x-forwarded-email": "a@example.com" }), { email: "a@example.com" });
});

test("busy while background work runs", async () => {
  let finish;
  const work = background(() => new Promise((r) => { finish = r; }));
  assert.deepEqual(await get("/api/busy"), { busy: true });
  finish();
  await work;
  assert.deepEqual(await get("/api/busy"), { busy: false });
});
