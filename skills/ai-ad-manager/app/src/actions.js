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
  if (a.source==="reddit") return a.payload?.method==="POST";
  return a.path==="interrupted launch" ||
    /\/(ads|copies)$/.test(a.path) || (["adGroups:mutate","adGroupAds:mutate"].includes(a.path) && !!a.payload?.[0]?.create);
}

function createdId(a) {
  const v=a.result || {};
  const id=v.id || v.copied_ad_id || v.copied_adset_id || v.copied_ad_set_id ||
    v.ad_object_ids?.[0] || v.results?.[0]?.resourceName?.split(/[~/]/).pop();
  return id ? String(id) : null;
}

// Only the operation for this target can complete it. Uploads and creatives
// still leave an ad to send.
function settleTarget(l,r,a,confirmedId) {
  const {record}=require("./launches");
  if (["sending","unknown"].includes(a.status))
    return record(r,"unknown",null,"Check "+a.path+" in the account");
  if (a.status!=="applied") return record(r,"failed",null,"Failed at "+a.path);
  if (r.target==="setup") {
    const container=l.package.results.find(t=>t.target==="container");
    if (container?.state==="ok" && a.path===String(container.adId)) return record(r,"ok");
  } else if (r.target==="keywords") {
    if (a.path==="adGroupCriteria:mutate") return record(r,"ok");
  } else if (a.source==="reddit" && !creates(a)) {
    return record(r,"ok");
  } else if (creates(a)) {
    const id=confirmedId || createdId(a);
    return id ? record(r,"ok",String(id)) : record(r,"unknown",null,"Confirm the created id");
  }
  record(r,"failed",null,"Interrupted at "+a.path);
}

async function recoverLaunch(l) {
  if (l.status!=="pushing") return;
  const {finish,record,save}=require("./launches");
  const results=l.package.results;
  const {rows}=await pool.query("SELECT * FROM ad_actions WHERE launch_id=$1 AND target_id IS NOT NULL ORDER BY id DESC",[l.id]);
  for (const r of results) {
    const a=rows.find(a=>a.target_id===r.target);
    if (a && r.state!=="ok") settleTarget(l,r,a);
  }
  if (results.every(r=>r.state==="not_sent" && !r.dryRun))
    record(results[0],"unknown",null,"Push interrupted. Check the account.");
  await ownedTransaction(async tx=>{
    const r=results.find(t=>t.state==="unknown");
    if (r) await tx.query(`INSERT INTO ad_actions(source,account,scope,path,status,launch_id,target_id,payload)
      SELECT $1,$2,'manual','interrupted launch','unknown',$3,$4,$5
      WHERE NOT EXISTS(SELECT FROM ad_actions WHERE launch_id=$3 AND status IN ('sending','unknown'))
      ON CONFLICT DO NOTHING`,[l.channel,l.package.account,l.id,r.target,{method:l.package.method}]);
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
      status:"unknown",account:l.package.account,payload:{method:l.package.method},results:l.package.results})),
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
  const {locked,save,finish}=require("./launches");
  return locked(a.launch_id,async l=>{
    if (l.status==="pushing") throw Error("Push still in progress");
    const pause=a.target_id?.startsWith("pause:");
    const r=l.package.results.find(t=>t.state==="unknown" && (!a.target_id || t.target===a.target_id));
    const complete=l.status==="unknown" && r || pause && l.parent_id && l.status==="pushed";
    if (r && status==="applied" && creates(a)) {
      if (!adId || !(a.source==="reddit"?/^[\w-]+$/:/^\d+$/).test(adId)) throw Error("Enter the confirmed ad id");
      if (l.channel==="meta" && r.target==="container") await require("./meta").checkCopiedSet(l,adId);
    }
    await ownedTransaction(async tx=>{
      await settle(tx);
      if (!complete) {
        if (direct) throw Error("Already reviewed");
        return;
      }
      if (r) settleTarget(l,r,{...a,status},adId);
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
  if (source==="meta") {
    let destination=body?.adset_id;
    if (/^\d+/.test(path)) {
      const object=await require("./platforms").meta.get(path.split("/")[0],{fields:"account_id"});
      if ("act_"+object.account_id !== account) throw new Error("Meta object belongs to another account");
      if (body?.status==="ACTIVE") destination=path;
    }
    if (destination) {
      // The process can die after logging the copy id but before saving it on the launch.
      const {rows}=await pool.query(`SELECT l.external_id,a.result FROM launches l
        LEFT JOIN ad_actions a ON l.external_id IS NULL AND a.launch_id=l.id
          AND a.target_id='container' AND a.path LIKE '%/copies' AND a.status='applied'
        WHERE l.channel='meta' AND l.package->>'type'='clone_adset'
          AND (l.external_id=$1 OR (l.external_id IS NULL AND l.status='pushing'))
          AND NOT (l.package->'results' @> '[{"target":"setup","state":"ok"}]')`,[String(destination)]);
      if (rows.some(row=>(row.external_id || createdId(row))===String(destination)))
        throw Error("Audience and cap not set. Finish the copy first.");
    }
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
    await settle("applied",source==="reddit" ? {id:result.data?.id} : result);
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
