"use strict";

const config = require("./config_store");
const { pool, exclusive, assertLeases, ownedTransaction } = require("./database");

function live(scope) {
  if (process.env.ACTUATOR_LIVE !== "true") return false;
  const s = config.get("sources");
  switch (scope) {
    case "manual": return s.writes_enabled;
    case "agent": return config.get("client").writes.enabled;
    case "core": return config.get("core_automation").apply_enabled;
    case "pause": return process.env.PAUSER_LIVE === "true" && s.pauser.enabled && !!s.meta.conversion_action;
    default: return false;
  }
}

// Only the owner of the account lease can leave a send in progress.
const lock = (source,account) => "send-" + source + "-" + account;
async function interrupt(source,account) {
  await ownedTransaction(db=>db.query(`UPDATE ad_actions SET status='unknown',settled_at=now(),
    result='{"error":"Send interrupted. Check the account."}' WHERE source=$1 AND account=$2 AND status='sending'`,[source,account]));
}
async function recover() {
  const {rows} = await pool.query("SELECT source,account FROM ad_actions WHERE status='sending'");
  for (const {source,account} of rows) {
    try { await exclusive(lock(source,account),()=>interrupt(source,account)); }
    catch(e) { if (!e.message.endsWith(" already running")) throw e; }
  }
}
async function send(source,account,...args) {
  return exclusive(lock(source,account),async()=>{
    await interrupt(source,account);
    return sendLocked(source,account,...args);
  });
}
async function sendLocked(source, account, scope, path, body, call, budgetBefore) {
  await config.refresh(true);
  if (!live(scope) || !account || account !== config.account(source)) throw new Error("Write locked or account changed");
  const sync = require("./sync");
  if (source !== "reddit") await sync.requireFresh(source, scope);
  if (scope === "core") await sync.requireFresh("hubspot");
  if (source==="meta" && /^\d+/.test(path)) {
    const object = await require("./platforms").meta.get(path.split("/")[0],{fields:"account_id"});
    if ("act_"+object.account_id !== account) throw new Error("Meta object belongs to another account");
  }
  const payload = JSON.stringify(body || {}, (key,v) => /^(bytes|file_url|access_token|refresh_token|authorization|token|secret)$/i.test(key) ? "[media]" : v);
  const [row] = (await pool.query(`INSERT INTO ad_actions(source,account,scope,path,payload,budget_before)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id`, [source,account,scope,path,payload,budgetBefore ?? null])).rows;
  if (!row) throw new Error("A write is pending or unknown. Check the account before continuing.");
  const settle = (status,result) => pool.query(`UPDATE ad_actions SET status=$2,result=$3,settled_at=now()
    WHERE id=$1 AND status='sending'`, [row.id,status,JSON.stringify(result)]);
  try {
    // Check after preflight reads and the audit insert, immediately before sending.
    await assertLeases();
    const result = await call();
    await settle("applied",source==="reddit" ? {ok:true} : result);
    return result;
  } catch (e) {
    const unknown = e.sent !== false;
    const evidence = {};
    if (unknown && source === "meta") {
      try {
        const api = require("./platforms").meta;
        if (/^\d+$/.test(path)) evidence.current = await api.get(path,{ fields:"id,status" });
        else if (body.name && !body.bytes) evidence.matches = (await api.all(path,{ fields:"id,name" }))
          .filter(a => a.name === body.name).map(a => a.id);
      } catch { /* A read cannot prove the write failed. */ }
    }
    await settle(unknown ? "unknown" : "failed", { ...evidence, error: e.message });
    if (unknown) Object.assign(e, { sent: null, message: "Unknown result. Check the account. " + e.message });
    throw e;
  }
}
module.exports = { live, send, recover };
