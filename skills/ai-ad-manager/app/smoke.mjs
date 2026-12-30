// Check the server in this process. No provider calls.
import assert from "node:assert/strict";
import server from "./src/server.js";
import db from "./src/database.js";
import request from "./test/request.js";

try {
  await server.boot();
  const get = path => request("GET",path);
  assert.equal((await get("/health")).ok,true);
  assert.equal(typeof (await get("/api/busy")).busy,"boolean");
  for (const path of ["/","/settings.html","/gads-core.html"]) {
    assert.match(await get(path),/<title>/i);
    console.log("ok",path);
  }
  for (const path of ["config","launches","creatives","pauser/history","gcore/latest","gads-agent/overview","gads-agent/program","gads-agent/sessions","gads-agent/digest",
    "overview?channel=meta","overview?channel=google","roi?channel=meta","roi?channel=google"]) {
    await get("/api/"+path);
    console.log("ok",path);
  }
} finally {
  await db.pool.end();
}
