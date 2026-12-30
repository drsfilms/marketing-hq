const { test, it } = require("node:test");
const assert = require("node:assert/strict");
const meta = require("../src/meta");
const api = require("@app/client/meta-ads");
const google = require("../src/google");
  it("one image used for two sizes is one entry carrying both labels", () => {
    const placements = { platforms: ["facebook", "instagram"], positions: { facebook: ["feed", "story"], instagram: ["stream", "story"] } };
    const pkg = { name: "L", link: "https://example.com", headline: "T", primaryText: "B", cta: "Sign up" };
    const ctx = { pageId: "758", igActor: "1784", placements, urlTags: "utm_campaign=x" };
    const same = meta.buildCreativeSpec(pkg, ctx, { mode: "multi", sizeKeys: ["square", "vertical"], hashes: { square: "h1", vertical: "h1" } });
    assert.deepEqual(same.asset_feed_spec.images, [{ hash: "h1", adlabels: [{ name: "square" }, { name: "vertical" }] }]);
    assert.equal(same.asset_feed_spec.asset_customization_rules.length, 2);
    const two = meta.buildCreativeSpec(pkg, ctx, { mode: "multi", sizeKeys: ["square", "vertical"], hashes: { square: "h1", vertical: "h2" } });
    assert.equal(two.asset_feed_spec.images.length, 2);
  });


const { timing }=require("@app/client");
const platforms=require("../src/platforms");
const account="2".repeat(10);
const sent=[];
let reply=()=>({});
global.fetch=async (url,init)=>{
  const request={url:new URL(url),...init};
  sent.push(request);
  assert.equal(request.url.host,"graph.facebook.com");
  const result=reply(request);
  return Response.json(result,{status:result.error?400:200});
};
test.before(()=>{
  for(const key of ["META_ACCESS_TOKEN","META_AD_ACCOUNT_ID","GOOGLE_ADS_CREDENTIALS",
    "GOOGLE_ADS_CUSTOMER_ID","HUBSPOT_TOKEN","ACTUATOR_LIVE","DATABASE_URL"]) delete process.env[key];
  timing.second=0;
});
test("no secrets means no connection",async()=>{
  assert.equal(meta.configured(),false);
  assert.equal(google.configured(),false);
  assert.equal(require("../src/hubspot_source").connected(),false);
  await assert.rejects(api.post("act_1/adcreatives",{}),/META_ACCESS_TOKEN/);
  assert.equal(sent.length,0);
  process.env.META_ACCESS_TOKEN="test-only-placeholder";
  process.env.META_AD_ACCOUNT_ID="9";
  process.env.GOOGLE_ADS_CUSTOMER_ID=account;
});
for(const path of ["me","act_x","-9","1/../me","123?access_token=x","?ids=1,no","1?method=post","1?_method=delete","1/ads/9"]){
  test("blocks unsafe read "+path,async()=>{
    const n=sent.length;
    await assert.rejects(meta.graphGet(path));
    assert.equal(sent.length,n);
  });
}
for(const fields of ["id,name","campaign{id,name}","a,b{c,d},e.limit(5){f,g}"]){
  test("keeps nested fields "+fields,async()=>{
    await meta.graphGet("act_9/adsets?limit=200&fields="+fields);
    const r=sent.at(-1);
    assert.equal(r.method,"GET");
    assert.equal(r.url.searchParams.get("fields"),fields);
    assert.equal(r.url.searchParams.get("limit"),"200");
    assert.equal(r.headers.authorization,"Bearer test-only-placeholder");
    assert.equal(r.url.href.includes("placeholder"),false);
  });
}
test("batch ids get one read per object",async()=>{
  reply=({url})=>({id:url.pathname.split("/").at(-1)});
  assert.deepEqual(await meta.graphGet("?ids=1,2&fields=id"),{1:{id:"1"},2:{id:"2"}});
});
test("insights preserve level, day, paging and actions without following arbitrary links",async()=>{
  reply=({url})=>url.searchParams.get("after")?{data:[]}:{data:[{actions:[{action_type:"lead",value:"3"}]}],
    paging:{next:"https://invalid.example/?after=abc&access_token=bad"}};
  const start="2026-01-01";
  const rows=await api.insights(9,{level:"ad",start,end:start});
  assert.equal(rows[0].actions.lead,3);
  const p=sent.at(-1).url.searchParams;
  assert.equal(p.get("after"),"abc");
  assert.equal(p.get("level"),"ad");
  assert.deepEqual(JSON.parse(p.get("time_range")),{since:start,until:start});
  assert.equal(p.get("time_increment"),"1");
});
test("read retries throttling",async()=>{
  let n=0;
  reply=()=>n++?{id:"1"}:{error:{code:17,message:"slow down"}};
  assert.equal((await meta.graphGet("1")).id,"1");
  assert.equal(n,2);
});
test("a rejected write is distinct from a lost response",async()=>{
  reply=()=>({error:{code:100,message:"Bad field"}});
  await assert.rejects(api.post("1",{status:"PAUSED"}),e=>e.sent===false && /Bad field/.test(e.message));
  const n=sent.length;
  reply=()=>{throw Error("lost")};
  await assert.rejects(api.post("1",{status:"PAUSED"}),e=>e.sent===null);
  assert.equal(sent.length,n+1);
});
test("account selection rejects invalid Meta and Google ids",()=>{
  assert.equal(meta.accountId(),"act_9");
  assert.throws(()=>api.account("9/ads"));
  assert.throws(()=>platforms.google.customer("9?x"));
});
test("Google search keeps the customer and row shape",async()=>{
  const rows=[{adGroup:{name:"Test"}}];
  platforms.google.search=async(id,q)=>{assert.equal(id,account);assert.equal(q,"SELECT ad_group.name FROM ad_group");return rows};
  assert.deepEqual((await google.post("googleAds:search",{query:"SELECT ad_group.name FROM ad_group"})).results,rows);
});
for(const family of ["adGroups","adGroupAds","adGroupCriteria","campaignCriteria","googleAds"]){
  test(family+" preserves operation order, status, names and validation",async()=>{
    const ops=[{update:{resourceName:"r",status:"PAUSED"}},{remove:"other"}];
    platforms.google.mutateResource=async(id,resource,operations,options)=>{
      assert.equal(id,account);
      assert.equal(resource,family);
      assert.deepEqual(operations,ops);
      assert.ok(options.validateOnly);
      return {results:[{resourceName:"r"}]};
    };
    const result=await google.post(family+":mutate",{[family==="googleAds"?"mutateOperations":"operations"]:ops,validateOnly:false});
    assert.equal(result.results[0].resourceName,"r");
  });
}
test("rejects unrelated mutations and changed accounts",async()=>{
  await assert.rejects(google.post("billingSetups:mutate",{}),/Unknown/);
  await assert.rejects(google.post("googleAds:mutate",{},{customer:"9"}),/customer/);
});
for(const status of ["ACTIVE","DELETED","UNKNOWN","ARCHIVED"]){
  test("refuses to archive "+status,async()=>{
    reply=()=>({status});
    await assert.rejects(meta.archivePausedAd("3"),/refusing to archive/);
  });
}
test("a paused ad is only previewed by default",async()=>{
  reply=()=>({status:"PAUSED"});
  assert.ok((await meta.archivePausedAd("3")).dryRun);
});
test.after(()=>assert.ok(sent.every(r=>r.url.host==="graph.facebook.com")));
