"use strict";

// Use the destination id for an ad and the source ad id for a copy.
const group = p => ["clone_adgroup","clone_adset"].includes(p.type);
function initial(p,id) {
  let targets;
  if (group(p)) {
    const ids=p.snapshot ? p.snapshot.ads.filter(a=>a.clonable && a.link &&
      (!p.adIds?.length || p.adIds.map(String).includes(String(a.id)))).map(a=>a.id) : p.adIds || [];
    targets=[{target:"container"}];
    if (p.type==="clone_adset") targets.push({target:"setup"});
    for (const sourceAdId of ids) targets.push({target:String(sourceAdId),sourceAdId});
    if (p.snapshot?.keywords.length) targets.push({target:"keywords"});
  } else {
    const sets=p.targets?.length?p.targets:[{adSetId:p.destinationAdGroupId || id,adSetName:p.adSetName}];
    targets=sets.map(t=>({...t,target:String(t.adSetId)}));
  }
  if (new Set(targets.map(t=>t.target)).size!==targets.length) throw Error("Duplicate launch target");
  return targets.map(t=>({...t,state:"not_sent",adId:null,error:null,replaced:false}));
}
const needsSetup = p => p.type==="clone_adset" && !p.results.some(r=>r.target==="setup" && r.state==="ok");
const live = l => l.package.results.filter(r=>r.state==="ok" && r.adId && !r.replaced && !["container","setup","keywords"].includes(r.target));
const missing = l => l.package.results.filter(r=>["failed","not_sent"].includes(r.state));
function retryable(l) {
  if (!["failed","rejected","pushed","approved"].includes(l.status) ||
      l.package.results.some(r=>r.state==="unknown")) return [];
  // Once a clone exists, repair it in place.
  if (group(l.package) && l.external_id) return [];
  return missing(l);
}
function restrict(p,results) {
  if (p.type || p.channel==="reddit") return;
  const sets=p.targets?.length ? p.targets : [{adSetId:results[0].adSetId,adSetName:p.adSetName}];
  p.targets=sets.filter(t=>results.some(r=>String(t.adSetId)===r.target));
  Object.assign(p,p.targets[0]);
}
module.exports={initial,group,needsSetup,live,missing,retryable,restrict};
