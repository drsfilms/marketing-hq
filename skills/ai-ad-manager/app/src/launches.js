"use strict";

const db = require("./db");
const {exclusive, ownedTransaction} = require("./database");
const writes = require("./actions");
const config = require("./config_store");
const meta = require("./meta");
const google = require("./google");
const reddit = require("./reddit");
const storage = require("./storage");

const api = {meta,google};
function targets(l) {
  return l.package.targets?.length ? l.package.targets :
    [{adSetId:l.ad_set_id,adSetName:l.package.adSetName}];
}

function ads(l) {
  const results = l.package.results;
  if (results?.length || l.package.type==="clone_adset" || l.package.type==="clone_adgroup")
    return (results || []).filter(r=>r.ok && r.adId && !r.replaced);
  return String(l.external_id || "").split(",").filter(Boolean).map((adId,i)=>({
    adId,ok:true,adSetId:l.package.destinationAdGroupId || targets(l)[i]?.adSetId || l.ad_set_id,
  }));
}

async function setStatus(channel,t,status) {
  return channel==="google" ? google.setAdStatus(t.adSetId,t.adId,status) : meta.setAdStatus(t.adId,status);
}

async function replace(parent,results,id) {
  const old = ads(parent);
  const errors = [];
  for (const t of old) {
    if (!results.some(r=>r.ok && !r.dryRun && String(r.adSetId)===String(t.adSetId))) continue;
    try {
      const out=await writes.track({account:parent.package.account},()=>setStatus(parent.channel,t,"PAUSED"));
      if (out.dryRun) throw Error("Manual writes locked");
      t.replaced=true;
    } catch(e) { errors.push("Old ad "+t.adId+" was not confirmed paused. "+e.message); }
  }
  const done=old.length && old.every(t=>t.replaced);
  await db.transition(parent.id,["pushed"],done?"superseded":"pushed",
    {results:old,supersededBy:done?id:null,error:errors.join(" | ")});
  return errors;
}

async function push(l) {
  const p = l.package, id=l.id;
  if (l.channel==="reddit") return {result:await reddit.push(p),results:[]};
  if (p.type?.startsWith("clone_")) {
    const clone={clone_adset:meta.duplicateAdSet,clone_ad:google.duplicateAd,clone_adgroup:google.duplicateAdGroup}[p.type];
    const result=await clone(p);
    const container=result.adSetId || result.newAdGroupId || p.destinationAdGroupId;
    const ids=result.createdAdIds || (p.type==="clone_ad" && result.adId ? [result.adId] : []);
    return {result,container,results:[
      ...ids.map(adId=>({adSetId:container,adId,ok:true})),
      ...(result.adErrors||[]).map(e=>({...e,ok:false,adSetId:container})),
    ]};
  }
  async function checkpoint(fields) {
    const row=await ownedTransaction(tx=>db.transition(id,["pushing"],"pushing",{hash:l.hash,...fields},tx));
    if (!row) throw Error("Push ownership changed");
    l.hash=row.hash;
  }
  const saveVideos=async metaVideos=>{
    await checkpoint({metaVideos});
    p.metaVideos=metaVideos;
  };
  const results=[];
  for (const t of targets(l)) {
    try {
      const r=await writes.track({launchId:id,targetId:t.adSetId},()=>api[l.channel].createAd({
        ...p,adSetId:t.adSetId,adGroupId:t.adSetId,adSetName:t.adSetName,
      },saveVideos));
      results.push({...t,adId:r.adId,dryRun:!!r.dryRun,payloads:r.payloads,ok:true});
    } catch(e) {
      results.push({...t,ok:false,unknown:e.sent===null,error:e.message,apiError:e.meta||e.google});
      if (e.sent===null) break;
    }
    await checkpoint({results,externalId:results.filter(r=>r.adId).map(r=>r.adId).join(",")||null});
  }
  return {results};
}

async function approve(id,actor,hash,banned) {
  const l=await db.transition(id,["pending_approval"],"pushing",{hash});
  if (!l) return {code:409,error:"Launch changed or already handled. Reload and review again."};
  let parent;
  try {
    const p=l.package;
    if (p.account!==config.account(l.channel)) throw Error("Switch back to the staged account");
    if (l.channel!=="reddit" && !p.type && (!p.link || banned(p.link))) throw Error("Choose an allowed destination URL");
    if (l.channel==="google" && p.snapshot?.ads.some(a=>a.link && banned(a.link)))
      throw Error("Source contains a banned destination URL");
    if (l.channel==="meta") {
      if (p.currency!==config.currency("meta")) throw Error("Currency changed. Stage a new launch.");
      await storage.verify(p);
    }
    if (l.parent_id) {
      parent=await db.getLaunch(l.parent_id);
      if (parent?.status!=="pushed" || !targets(l).every(t=>ads(parent).some(a=>String(a.adSetId)===String(t.adSetId))))
        throw Error("The parent ad was replaced or is no longer live");
    }
    await db.addEvent(id,{actor,action:"approved",detail:{hash}});
  } catch(e) {
    await db.transition(id,["pushing"],"pending_approval",{error:e.message});
    return {code:409,error:e.message};
  }
  let out;
  try {
    out=await writes.track({account:l.package.account,launchId:id,targetId:l.package.destinationAdGroupId || l.ad_set_id},()=>push(l));
  } catch(e) {
    const status=e.sent===null ? "unknown" : "failed";
    await ownedTransaction(tx=>db.transition(id,["pushing"],status,{externalId:e.newAdSetId,error:e.message},tx));
    await db.addEvent(id,{actor,action:status,detail:{error:e.message}});
    return {code:502,error:e.message,detail:e.meta||e.google};
  }
  const {result,results,container}=out;
  const ok=results.filter(r=>r.ok);
  const failed=results.filter(r=>!r.ok);
  const dry=result ? result.dryRun : ok.length && ok.every(r=>r.dryRun);
  const status=failed.some(r=>r.unknown) ? "unknown" : dry ? "approved" : result || ok.length ? "pushed" : "failed";
  const externalId=result?.adId || ok.filter(r=>r.adId).map(r=>r.adId).join(",") || null;
  const errors=failed.map(r=>r.error || "Copy failed");
  if (parent && ok.some(r=>!r.dryRun)) errors.push(...await replace(parent,results,id));
  const error=(errors.length && ((ok.length || result ? "partial: " : "")+errors.join(" | "))) || null;
  const launch=await ownedTransaction(tx=>db.transition(id,["pushing"],status,{results,externalId,error,container},tx));
  await db.addEvent(id,{actor,action:status,detail:{results,error,adErrors:result?.adErrors}});
  if (status==="failed" || status==="unknown") return {code:502,error,launch,results,detail:failed[0]?.apiError};
  return {launch,results,result:result || (dry ? {dryRun:true} : undefined),warning:error};
}

function approveLaunch(id,actor,hash,banned) {
  return exclusive("launch-"+id,async()=>{
    const parent=(await db.getLaunch(id))?.parent_id;
    const run=()=>approve(id,actor,hash,banned);
    return parent ? exclusive("launch-"+parent,run) : run();
  });
}
module.exports={approveLaunch,ads,setStatus};
