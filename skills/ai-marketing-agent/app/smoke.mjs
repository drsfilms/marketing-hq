// Checks a running installation from the inside: node smoke.mjs. Free: it sends nothing to Slack and starts no run.
// With --sandbox it also starts one sandbox for a few seconds (under one cent).
import crypto from "node:crypto";
import { db } from "./lib/db.mjs";
import { getSettings } from "./lib/settings.mjs";
import * as store from "./lib/storage.mjs";
import * as slack from "./lib/slack.mjs";
import { readSlackTokens, vaultReady } from "./lib/vault.mjs";
import { cfg, probeSandbox } from "./lib/sandbox.mjs";
import { spentToday } from "./lib/spend.mjs";
import { toolGuide } from "./lib/tools.mjs";

let failed = 0;
const ok = (m) => console.log("ok  ", m);
const todo = (m) => console.log("TODO", m);
const fail = (m) => { failed++; console.log("FAIL", m); };

try {
  const d = await db();
  const st = await getSettings(d, { fresh: true });
  await spentToday(d);
  ok(`database; at most $${st.runLimit} a request, $${st.dayLimit} a day`);

  const key = `smoke/${crypto.randomBytes(6).toString("hex")}.txt`, body = Buffer.from(new Date().toISOString());
  await store.putBuffer(key, body, "text/plain");
  (await store.getBuffer(key))?.equals(body) ? ok("stored files: write and read") : fail("a stored file came back different");
  await store.remove(key);

  ok(`${(await toolGuide()).split("\n").length} tools`);
  cfg.available() ? ok("sandboxes are available") : todo("no sandboxes here: they exist on Cloudflare and under `app.mjs dev`");
  if (process.argv.includes("--sandbox")) {
    const p = await probeSandbox();
    p.exit === 0 && /^node v\d+/.test(p.stdout) ? ok(`sandbox: ${p.stdout.trim()}`) : fail(`sandbox: exit ${p.exit} ${p.stdout} ${p.stderr}`);
  }

  st.site ? ok(`public address: ${st.site}`) : todo("public address: open the status page once");
  vaultReady() ? ok("TOKEN_KEY is set") : todo("the secret TOKEN_KEY is not set: values pasted on the setup page cannot be saved");
  if (!slack.tokensFromSecrets()) {
    const saved = await readSlackTokens(d);
    if (saved.unreadable) fail("the saved Slack values cannot be read with this TOKEN_KEY: paste them again on the setup page");
    else slack.setTokens(saved);
  }
  if (!slack.slackConfigured()) todo("Slack is not connected: follow the setup steps on the status page");
  else {
    const me = await slack.whoami();
    me ? ok(`Slack: workspace "${me.team}"`) : fail("Slack does not accept the bot token");
    if (me) (await slack.userInfo(me.userId)).found ? ok("Slack user lookup") : fail("Slack user lookup (scope users:read)");
  }
} catch (e) {
  fail(e.stack || e.message);
}
console.log(failed ? `SMOKE FAILED: ${failed}` : "SMOKE ALL PASS");
process.exit(failed ? 1 : 0);
