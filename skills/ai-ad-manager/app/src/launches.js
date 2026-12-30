"use strict";

const db = require("./db");
const {pool,exclusive,ownedTransaction} = require("./database");
const writes = require("./actions");
const config = require("./config_store");
const meta = require("./meta");
const google = require("./google");
const reddit = require("./reddit");
const storage = require("./storage");
const {live:ads,group,missing,needsSetup} = require("./targets");

function locked(id,fn) {
  return exclusive("launch-"+id,async()=>{
    const l=await db.getLaunch(id);
    if (!l) throw Error("Launch not found");
    return l.parent_id ? exclusive("launch-"+l.parent_id,()=>fn(l)) : fn(l);
  });
}

function setStatus(channel,t,status) {
  return channel==="google" ? google.setAdStatus(t.adSetId,t.adId,status) : meta.setAdStatus(t.adId,status);
}

function record(r,state,adId=null,error=null) {
  Object.assign(r,{state,adId,error});
}
function fail(r,e) {
  record(r,e.sent===null?"unknown":"failed",null,e.message);
  r.apiError=e.meta||e.google;
}
function identity(l) {
  const p=l.package;
  const container=p.results.find(r=>r.target==="container")?.adId || p.destinationAdGroupId;
  if (container) for (const r of p.results) r.adSetId=container;
  const externalId=group(p) ? container : ads(l).map(r=>r.adId).join(",") || null;
  return {container,externalId};
}

async function save(l,status,fields={},tx) {
  const update=conn=>db.transition(l.id,[l.status],status,{
    hash:l.hash,results:l.package.results,...identity(l),...fields,
  },conn);
  const row=await (tx ? update(tx) : ownedTransaction(update));
  if (!row) throw Error("Launch changed during delivery");
  l.hash=row.hash;
  l.status=row.status;
  return row;
}

async function replace(l) {
  const parent=await db.getLaunch(l.parent_id);
  const warnings=[];
  for (const old of ads(parent)) {
    const target=l.package.results.find(r=>r.target===old.target);
    if (!target) continue;
    let reason=target.error || "Replacement was not sent";
    if (target.state==="ok") {
      try {
        const targetId="pause:"+old.target;
        const {rows:[prior]}=await pool.query("SELECT status FROM ad_actions WHERE launch_id=$1 AND target_id=$2 ORDER BY id DESC LIMIT 1",[l.id,targetId]);
        if (prior && prior.status!=="applied") throw Error("Check the previous pause request in Settings");
        if (!prior) {
          const result=await writes.track({account:parent.package.account,launchId:l.id,targetId},
            ()=>setStatus(parent.channel,old,"PAUSED"));
          if (result.dryRun) throw Error("Manual writes locked");
        }
        old.replaced=true;
        continue;
      } catch(e) { reason=e.message; }
    }
    warnings.push("Old ad "+old.adId+" may still be running. "+reason);
  }
  const done=!ads(parent).length && !missing(parent).length;
  if (parent.status==="pushed") await save(parent,done?"superseded":"pushed",
    {supersededBy:done?l.id:null,error:done?null:warnings.join(" | ") || null});
  return warnings;
}

// Delivery, crash recovery and human review all end here.
async function finish(l,actor,result) {
  const results=l.package.results;
  const dry=results.every(r=>r.dryRun);
  const any=results.some(r=>r.state==="ok");
  const status=results.some(r=>r.state==="unknown")?"unknown":dry?"approved":any?"pushed":"failed";
  const errors=results.filter(r=>!r.dryRun && r.state!=="ok").map(r=>r.target+" — "+(r.error||"Not sent"));
  if (any && needsSetup(l.package)) errors.unshift("Audience and cap not set");
  if (l.parent_id && !dry) errors.push(...await replace(l));
  const error=errors.length ? (any?"partial: ":"")+errors.join(" | ") : null;
  const launch=await save(l,status,{error});
  await db.addEvent(l.id,{actor,action:status,detail:{results,error}});
  const out={launch,results,result:result || (dry?{dryRun:true}:undefined),warning:error};
  if (["failed","unknown"].includes(status)) Object.assign(out,{code:502,error,detail:results.find(r=>r.apiError)?.apiError});
  return out;
}

function accept(r,response) {
  if (response.dryRun) {
    r.dryRun=true;
    r.payloads=response.payloads;
    return;
  }
  record(r,"ok",response.adId);
}

function copies(l,result) {
  const rows=l.package.results;
  const container=rows.find(r=>r.target==="container");
  if (result.dryRun) {
    if (!l.external_id) for (const r of rows) r.dryRun=true;
    return;
  }
  if (result.adId) record(container,"ok",result.adId);
  for (const e of result.adErrors || []) {
    const target=rows.find(r=>r.target===(e.keywords?"keywords":String(e.sourceAdId)));
    if (target) record(target,e.unknown?"unknown":"failed",null,e.error);
  }
  for (const {sourceAdId,adId} of result.copies || []) {
    const target=rows.find(r=>r.target===String(sourceAdId));
    if (target) record(target,"ok",adId);
  }
  const keywords=rows.find(r=>r.target==="keywords");
  if (keywords && result.createdKeywordCount) record(keywords,"ok");
}

// Save the paused set and its setup separately. A repair starts at the first gap.
async function finishMetaCopy(l,id,opts) {
  const p=l.package;
  if (opts && !meta.live()) return {dryRun:true};
  if (needsSetup(p)) {
    const setup=p.results.find(r=>r.target==="setup");
    try {
      await meta.setupAdSet(id,p.setupPatch);
    } catch(e) {
      if (e.code==="LEASE_LOST") throw e;
      fail(setup,e);
      return {};
    }
    record(setup,"ok");
    await save(l,"pushing");
  }
  const ids=missing(l).map(r=>r.sourceAdId);
  if (!ids.length) return {};
  return opts ? meta.copyMissingAds(ids,id,{...opts,heldIds:ads(l).map(r=>r.adId)})
    : meta.copyAdsIntoAdSet(ids,id);
}

async function push(l) {
  const p=l.package;
  if (group(p)) {
    const clone=p.type==="clone_adset"?meta.duplicateAdSet:google.duplicateAdGroup;
    const result=await writes.track({targetId:"container"},()=>clone(p));
    copies(l,result);
    if (p.type==="clone_adset" && !result.dryRun) {
      await save(l,"pushing");
      const children=await finishMetaCopy(l,result.adId);
      copies(l,children);
      Object.assign(result,children);
      result.appliedRules={...result.appliedRules,createdAds:ads(l).length};
    }
    return result;
  }
  const saveVideos=async metaVideos=>{
    await save(l,"pushing",{metaVideos});
    p.metaVideos=metaVideos;
  };
  let result;
  for (const r of p.results) {
    try {
      const response=await writes.track({targetId:r.target},()=>{
        if (l.channel==="reddit") return reddit.push(p);
        if (p.type==="clone_ad") return google.duplicateAd(p);
        const api=l.channel==="google"?google:meta;
        return api.createAd({...p,adSetId:r.adSetId,adGroupId:r.adSetId,adSetName:r.adSetName},saveVideos);
      });
      accept(r,response);
      if (p.type || l.channel==="reddit") result=response;
    } catch(e) {
      fail(r,e);
      if (r.state==="unknown") break;
    }
    await save(l,"pushing");
  }
  return result;
}

function approveLaunch(id,actor,hash,banned) {
  return locked(id,async()=>{
    const l=await db.transition(id,["pending_approval"],"pushing",{hash});
    if (!l) return {code:409,error:"Launch changed or already handled. Reload and review again."};
    const p=l.package;
    try {
      if (p.account!==config.account(l.channel)) throw Error("Switch back to the staged account");
      if (l.channel!=="reddit" && !p.type && (!p.link || banned(p.link))) throw Error("Choose an allowed destination URL");
      if (l.channel==="google" && p.snapshot?.ads.some(a=>a.link && banned(a.link))) throw Error("Source contains a banned destination URL");
      if (l.channel==="meta") {
        if (p.currency!==config.currency("meta")) throw Error("Currency changed. Stage a new launch.");
        await storage.verify(p);
      }
      if (l.parent_id) {
        const parent=await db.getLaunch(l.parent_id);
        if (parent?.status!=="pushed" || !p.results.every(r=>ads(parent).some(a=>a.target===r.target)))
          throw Error("The parent ad was replaced or is no longer live");
      }
      await db.addEvent(id,{actor,action:"approved",detail:{hash}});
    } catch(e) {
      await save(l,"pending_approval",{error:e.message});
      return {code:409,error:e.message};
    }
    let result;
    try {
      result=await writes.track({account:p.account,launchId:id},()=>push(l));
    } catch(e) {
      if (!group(p) || e.code==="LEASE_LOST") throw e;
      if (p.results[0].state==="ok") throw e;
      fail(p.results[0],e);
    }
    await save(l,"pushing");
    return finish(l,actor,result);
  });
}

async function repair(l,opts,actor) {
  if (l.status!=="pushed" || !l.external_id || l.package.account!==config.account(l.channel))
    throw Error("Review the launch and account before copying more ads");
  const todo=missing(l).filter(r=>r.target!=="container");
  if (!todo.length || !group(l.package)) throw Error("No missing ads");
  await save(l,"pushing");
  let result;
  try {
    result=await writes.track({launchId:l.id,account:l.package.account},()=>l.channel==="google"
      ? google.duplicateAdGroup(l.package,{existingGroup:l.external_id,missing:new Set(todo.map(r=>r.target))})
      : finishMetaCopy(l,l.external_id,opts));
    copies(l,result);
  } catch(e) {
    if (e.code==="LEASE_LOST") throw e;
    const target=todo.find(r=>r.state!=="ok");
    if (target) fail(target,e);
    await finish(l,actor);
    throw e;
  }
  return finish(l,actor,result);
}

module.exports={approveLaunch,ads,setStatus,locked,save,finish,record,repair};
