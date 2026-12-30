"use strict";

const config = require("./config_store");
const { pool, exclusive, assertLeases, ownedTransaction } = require("./database");

const context = new (require("node:async_hooks").AsyncLocalStorage)();
const track = (info,fn) => context.run({...context.getStore(),...info},fn);

function live(scope) {
  if (Object.keys(config.warnings()).length || process.env.ACTUATOR_LIVE !== "true") return false;
  const s = config.get("sources");
  switch (scope) {
    case "manual": return s.writes_enabled;
    case "agent": return config.get("client").writes.enabled;
    case "core": return config.get("core_automation").apply_enabled;
    case "pause": return process.env.PAUSER_LIVE === "true" && s.pauser.enabled && config.hasConversion();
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
  const launches = require("./db");
  const stuck = await pool.query("SELECT id FROM launches WHERE status='pushing'");
  for (const {id} of stuck.rows) {
    try {
      await exclusive("launch-"+id,()=>ownedTransaction(async db=>{
        const row=await launches.transition(id,["pushing"],"unknown",{error:"Push interrupted. Check the account."},db);
        if (!row) return;
        // A crash between requests can leave no outstanding request to review.
        await db.query(`INSERT INTO ad_actions(source,account,scope,path,status,launch_id,target_id)
          SELECT $1,$2,'manual','interrupted launch','unknown',$3,$4
          WHERE NOT EXISTS(SELECT FROM ad_actions WHERE launch_id=$3 AND status IN ('sending','unknown'))
          ON CONFLICT DO NOTHING`,[row.channel,row.package.account || config.account(row.channel),id,row.ad_set_id]);
      }));
    } catch(e) { if (!e.message.endsWith(" already running")) throw e; }
  }
  await pool.query(`UPDATE gcore_negatives SET status='unknown',error='Apply interrupted. Check the account.'
    WHERE status='applying' AND NOT EXISTS(SELECT FROM job_leases WHERE name='core-apply' AND expires_at>clock_timestamp())`);
}

async function review(id,{status,adId},actor) {
  if (!["applied","failed"].includes(status)) throw Error("Confirm the result in the account");
  if (adId && !/^\d+$/.test(adId)) throw Error("Expected a numeric ad id");
  const launches = require("./db");
  return require("./database").transaction(async db=>{
    const {rows}=await db.query(`UPDATE ad_actions SET reviewed_by=$2,status=$3,settled_at=now()
      WHERE id=$1 AND status='unknown' RETURNING *`,[id,actor,status]);
    const a=rows[0];
    if (!a) return [];
    if (a.negative_id) await db.query(`UPDATE gcore_negatives SET status=$2,decided_by=$3,decided_at=now(),
      error=null WHERE id=$1 AND status='unknown'`,[a.negative_id,status,actor]);
    if (a.launch_id) {
      const l=await launches.getLaunch(a.launch_id,db);
      if (l?.status==="pushing") throw Error("Push still in progress");
      if (l?.status==="unknown") {
        const results=l.package.results || [];
        const r=results.find(t=>t.unknown);
        if (r) Object.assign(r,{unknown:false,ok:status==="applied",adId:adId || null,error:null});
        else if (adId && status==="applied") results.push({adSetId:a.target_id || l.ad_set_id,adId,ok:true});
        const ids=results.filter(t=>t.ok && t.adId).map(t=>t.adId);
        const externalId=l.package.type?.startsWith("clone_") && l.external_id ? l.external_id : ids.join(",") || null;
        const pushed=status==="applied" || !!externalId;
        await launches.transition(l.id,["unknown"],pushed?"pushed":"failed",
          {results,externalId,error:status==="failed"?"Marked failed after review":null},db);
      }
    }
    return [{id:a.id}];
  });
}
async function send(source,account,...args) {
  return exclusive(lock(source,account),async()=>{
    await interrupt(source,account);
    return sendLocked(source,account,...args);
  });
}
async function sendLocked(source, account, scope, path, body, call, budgetBefore) {
  await config.refresh(true);
  const expected=context.getStore()?.account;
  if ((expected && account!==expected) || !live(scope) || !account || account !== config.account(source)) throw new Error("Write locked or account changed");
  const sync = require("./sync");
  if (source !== "reddit") await sync.requireFresh(source, scope);
  if (scope === "core") await sync.requireFresh("hubspot");
  if (source==="meta" && /^\d+/.test(path)) {
    const object = await require("./platforms").meta.get(path.split("/")[0],{fields:"account_id"});
    if ("act_"+object.account_id !== account) throw new Error("Meta object belongs to another account");
  }
  const {launchId,targetId,negativeId} = context.getStore() || {};
  const payload = JSON.stringify(body || {}, (key,v) => /^(bytes|file_url|access_token|refresh_token|authorization|token|secret)$/i.test(key) ? "[media]" : v);
  const [row] = (await pool.query(`INSERT INTO ad_actions(source,account,scope,path,payload,budget_before,launch_id,target_id,negative_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`, [source,account,scope,path,payload,budgetBefore ?? null,launchId??null,targetId??null,negativeId??null])).rows;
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
module.exports = { live, send, recover, track, review };
