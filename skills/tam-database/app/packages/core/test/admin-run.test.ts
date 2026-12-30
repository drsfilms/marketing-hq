import "./setup";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";
import { isBusy, readRun, saveUpload, startRun, whileBusy, AdminError } from "../src/admin-run";
import { giveUpTeamRole, teamAccessMode } from "../src/db/index";
import { release } from "../src/db/release";
import { MIGRATIONS } from "../src/migrations/index";
import { freshDb } from "./helpers";

const PASSWORD = "it's-a-test-password";
let t: Awaited<ReturnType<typeof freshDb>>;
before(async () => {
  t = await freshDb("admin_run");
  process.env.DATABASE_URL = t.url;
  // The commands are processes of their own: give them a project folder with the made-up seller in clients/.
  const app = resolve(import.meta.dirname, "../../.."), root = mkdtempSync(join(tmpdir(), "tam-root-"));
  cpSync(join(app, "app.json"), join(root, "app.json"));
  for (const dir of ["packages", "node_modules"]) symlinkSync(join(app, dir), join(root, dir));
  mkdirSync(join(root, "clients"));
  cpSync(join(app, "clients/hubspot.json"), join(root, "clients/hubspot.json"));
  cpSync(join(import.meta.dirname, "fixtures/company.json"), join(root, "clients/company.json"));
  process.chdir(root);
});
after(() => t.drop());

const refused = (script: unknown, args: unknown, why: RegExp) => assert.throws(() => startRun(script, args), (e) => e instanceof AdminError && why.test(e.message));

describe("release", () => {
  it("lists every migration of the folder", () => {
    const files = readdirSync(new URL("../src/migrations", import.meta.url)).filter((f) => /^\d{4}_/.test(f)).map((f) => f.replace(/\.ts$/, ""));
    assert.deepEqual(Object.keys(MIGRATIONS), files.sort());
  });

  it("writes the dictionary only when it changed, and can run again", async () => {
    const logs: string[] = [];
    await release(t.db, (m) => logs.push(m));
    await release(t.db, (m) => logs.push(m));
    assert.equal(logs.filter((m) => m.startsWith("Data dictionary")).length, 1);
  });

  it("gives the team role the accounts, and neither keys nor HubSpot's own records", async () => {
    process.env.TEAM_DB_PASSWORD = PASSWORD;
    try {
      const logs: string[] = [];
      for (let n = 0; n < 2; n++) await release(t.db, (m) => logs.push(m)); // makes the role, then updates it
      assert.deepEqual(logs, []);
      assert.equal(teamAccessMode(), "team_role");
      const url = new URL(t.url);
      url.username = "tam_team";
      url.password = PASSWORD;
      const team = new Kysely<any>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: url.toString() }) }) });
      try {
        await sql`select count(*) from accounts`.execute(team);
        for (const table of ["api_keys", "hs_note", "hs_contact", "hs_submission"]) await assert.rejects(sql`select * from ${sql.table(table)}`.execute(team), /permission denied/);
        await assert.rejects(sql`update accounts set name = 'x'`.execute(team), /read-only|permission denied/);
      } finally { await team.destroy(); }
      giveUpTeamRole();
      assert.equal(teamAccessMode(), "owner_read_only");
    } finally { delete process.env.TEAM_DB_PASSWORD; }
  });
});

describe("admin commands over HTTP", () => {
  it("takes only its own scripts, and only uploaded files", () => {
    refused("../../evil", [], /script must be/);
    refused("import", "--file x", /list/);
    refused("import", ["--file", "/etc/passwd"], /upload the file first/);
    refused("import", ["--file=../../clients/company.json"], /upload the file first/);
    refused("import", ["--file"].concat("/tmp/tam-uploads/../../etc/passwd"), /upload the file first/);
  });

  it("runs a command, one at a time, and hands out its output in parts", async () => {
    const run = startRun("admin", ["stats"]);
    assert.equal(isBusy(), true);
    refused("admin", ["stats"], /still running/);
    const first = await readRun(run, 0, 60_000);
    assert.equal(first.done, true);
    assert.equal(first.code, 0, first.output);
    assert.match(first.output, /accounts/);
    assert.equal((await readRun(run, first.next)).output, "");
    assert.equal(isBusy(), false);
  });

  it("reports a command that fails", async () => {
    const r = await readRun(startRun("admin", ["keys", "create"]), 0, 60_000);
    assert.equal(r.code, 1);
    assert.match(r.output, /--name and --by are required/);
  });

  it("imports an uploaded list", async () => {
    const up = await saveUpload("../My list (1).csv", new Blob(["Domain,Name\nexample-shop.com,Example Shop\n"]).stream());
    assert.match(up.path, /\/My_list_1_\.csv$/);
    assert.equal(readFileSync(up.path, "utf8").length, up.bytes);
    const r = await readRun(startRun("import", ["--file", up.path, "--no-upload", "--as-of", "2026-01-31"]), 0, 60_000);
    assert.equal(r.code, 0, r.output);
    assert.equal((await t.db.selectFrom("accounts").select("domain").execute()).length, 1);
  });

  it("is busy while an account request runs", async () => {
    await whileBusy(async () => assert.equal(isBusy(), true));
    assert.equal(isBusy(), false);
  });
});
