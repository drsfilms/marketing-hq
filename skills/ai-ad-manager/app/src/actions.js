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
  const launches=require("./launches");
  const stuck=await pool.query("SELECT id FROM launches WHERE status='pushing'");
  for (const {id} of stuck.rows) {
    try { await launches.locked(id,recoverLaunch); }
    catch(e) { if (!e.message.endsWith(" already running")) throw e; }
  }
  await pool.query(`UPDATE gcore_negatives n SET
    status=CASE WHEN EXISTS(SELECT FROM ad_actions WHERE negative_id=n.id AND status<>'failed') THEN 'unknown' ELSE 'pending' END,
    error='Apply interrupted. Check the account.'
    WHERE status='applying' AND NOT EXISTS(SELECT FROM job_leases WHERE name='core-apply' AND expires_at>clock_timestamp())`);
}

function creates(a) {
  return a.source==="reddit" || a.path==="interrupted launch" ||
    /\/(ads|copies)$/.test(a.path) || (["adGroups:mutate","adGroupAds:mutate"].includes(a.path) && !!a.payload?.[0]?.create);
}

function createdId(a) {
  const v=a.result || {};
  const id=v.id || v.copied_ad_id || v.copied_adset_id || v.copied_ad_set_id ||
    v.ad_object_ids?.[0] || v.results?.[0]?.resourceName?.split(/[~/]/).pop();
  return id ? String(id) : null;
}

async function recoverLaunch(l) {
  if (l.status!=="pushing") return;
  const {finish,record,save}=require("./launches");
  const results=l.package.results;
  const {rows}=await pool.query("SELECT * FROM ad_actions WHERE launch_id=$1 AND target_id IS NOT NULL ORDER BY id DESC",[l.id]);
  for (const r of results) {
    const targetRows=rows.filter(a=>a.target_id===r.target);
    const a=targetRows[0];
    if (!a || r.state==="ok") continue;
    // The new ad set already exists when its targeting is patched.
    if (r.target==="container") {
      const copied=targetRows.find(a=>a.status==="applied" && creates(a));
      if (copied) {
        r.adId=createdId(copied);
        if (a.status==="applied" && r.adId) {
          record(r,"ok",r.adId);
          continue;
        }
      }
    }
    if (["sending","unknown"].includes(a.status)) {
      record(r,"unknown",r.adId,"Check "+a.path+" in the account");
    } else if (a.status==="applied" && creates(a)) {
      const id=createdId(a);
      if (id) record(r,"ok",id);
      else record(r,"unknown",null,"Confirm the created id");
    } else record(r,"failed",r.adId,"Interrupted at "+a.path);
  }
  if (results.every(r=>r.state==="not_sent" && !r.dryRun))
    record(results[0],"unknown",null,"Push interrupted. Check the account.");
  await ownedTransaction(async tx=>{
    const r=results.find(t=>t.state==="unknown");
    if (r) await tx.query(`INSERT INTO ad_actions(source,account,scope,path,status,launch_id,target_id)
      SELECT $1,$2,'manual','interrupted launch','unknown',$3,$4
      WHERE NOT EXISTS(SELECT FROM ad_actions WHERE launch_id=$3 AND status IN ('sending','unknown'))
      ON CONFLICT DO NOTHING`,[l.channel,l.package.account,l.id,r.target]);
    await save(l,"pushing",{},tx);
  });
  return finish(l,"recovery");
}

// The send lock allows one open request per account. Other interrupted
// launches and negatives can still be reviewed on their own rows.
async function outstanding() {
  const {rows}=await pool.query(`SELECT * FROM ad_actions ORDER BY (status IN ('unknown','sending')) DESC,id DESC LIMIT 100`);
  const launches=await pool.query(`SELECT id,channel,package FROM launches l WHERE status='unknown'
    AND NOT EXISTS (SELECT FROM ad_actions WHERE launch_id=l.id AND status IN ('unknown','sending'))`);
  const negatives=await pool.query(`SELECT id,term,campaign_id FROM gcore_negatives n WHERE status='unknown'
    AND NOT EXISTS (SELECT FROM ad_actions WHERE negative_id=n.id AND status IN ('unknown','sending'))`);
  return [
    ...launches.rows.map(l=>({id:"launch-"+l.id,launch_id:l.id,source:l.channel,path:"interrupted launch",
      status:"unknown",account:l.package.account,results:l.package.results})),
    ...negatives.rows.map(n=>({...n,id:"negative-"+n.id,source:"google",path:"interrupted negative",status:"unknown"})),
    ...rows,
  ].map(a=>({...a,requiresId:Boolean(a.launch_id && creates(a))}));
}

async function review(id,{status,adId},actor) {
  if (!["applied","failed"].includes(status)) throw Error("Confirm the result in the account");
  const direct=/^(launch|negative)-(\d+)$/.exec(id);
  const a=direct ? (await outstanding()).find(a=>a.id===id) :
    (await pool.query("SELECT * FROM ad_actions WHERE id=$1 AND status='unknown'",[id])).rows[0];
  if (!a) return [];
  const settle=async tx=>{
    if (direct) {
      const field=direct[1]==="launch"?"launch_id":"negative_id";
      if ((await tx.query(`SELECT FROM ad_actions WHERE ${field}=$1 AND status IN ('unknown','sending')`,[direct[2]])).rows.length)
        throw Error("Review the open action first");
    } else {
      const changed=await tx.query(`UPDATE ad_actions SET reviewed_by=$2,status=$3,settled_at=now()
        WHERE id=$1 AND status='unknown' RETURNING id`,[id,actor,status]);
      if (!changed.rows.length) throw Error("Already reviewed");
    }
    const negativeId=a.negative_id || (direct?.[1]==="negative" && direct[2]);
    if (negativeId) {
      const changed=await tx.query(`UPDATE gcore_negatives SET status=$2,decided_by=$3,decided_at=now(),
        error=null WHERE id=$1 AND status='unknown' RETURNING id`,[negativeId,status,actor]);
      if (direct && !changed.rows.length) throw Error("Already reviewed");
    }
  };
  if (!a.launch_id) {
    await require("./database").transaction(settle);
    return [{id}];
  }
  const {locked,record,save,finish}=require("./launches");
  return locked(a.launch_id,async l=>{
    if (l.status==="pushing") throw Error("Push still in progress");
    const pause=a.target_id?.startsWith("pause:");
    const r=l.package.results.find(t=>t.state==="unknown" && (!a.target_id || t.target===a.target_id));
    const complete=l.status==="unknown" && r || pause && l.parent_id && l.status==="pushed";
    await ownedTransaction(async tx=>{
      await settle(tx);
      if (!complete) {
        if (direct) throw Error("Already reviewed");
        return;
      }
      if (r) {
        if (r.target==="container" && r.adId && status==="applied" && !creates(a)) {
          // The earlier copy supplied this id. Only the patch was in doubt.
          record(r,"ok",r.adId);
        } else if (status==="applied" && creates(a)) {
          if (!adId || !(a.source==="reddit"?/^[\w-]+$/:/^\d+$/).test(adId)) throw Error("Enter the confirmed ad id");
          record(r,"ok",String(adId));
        } else record(r,"failed",r.adId,status==="failed"?"Marked failed after review":"Setup completed without creating the ad");
      }
      await save(l,"pushing",{},tx);
    });
    if (!complete) return [{id}];
    const out=await finish(l,actor);
    return [{id,launch:out.launch,warning:out.warning}];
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
  const unresolved=await pool.query(`SELECT FROM launches WHERE channel=$1 AND package->>'account'=$2
    AND status='unknown' LIMIT 1`,[source,account]);
  if (unresolved.rows.length) throw Error("A launch is unknown. Check the account before continuing.");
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
module.exports = { live, send, recover, track, review, outstanding };
