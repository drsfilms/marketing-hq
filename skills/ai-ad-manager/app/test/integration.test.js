"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
for (const key of ["DATABASE_URL","FILES_URL","ACTUATOR_LIVE","PAUSER_LIVE","REDDIT_CLIENT_ID","META_AD_ACCOUNT_ID","GOOGLE_ADS_CUSTOMER_ID"]) delete process.env[key];
process.env.FILES_DIR = fs.mkdtempSync("./test/files-");
const unexpected = [];
process.env.HUBSPOT_TOKEN="offline-test";
require("@app/client").timing.second=0;
const {meta, google, ai} = require("../src/platforms");

const sync = require("../src/sync");
const {pool,exclusive} = require("../src/database");
const zone = "America/New_York", today = sync.today(zone), yesterday = sync.shift(today,-1);
const rows = [{date:yesterday,campaign_id:"1",campaign_name:"A",spend:60,reach:600,impressions:1200,
  inline_link_clicks:1,actions:{lead:3}},{date:today,campaign_id:"1",campaign_name:"A",spend:20,
  reach:200,impressions:400,inline_link_clicks:2,actions:{lead:1}}];
const inside = ({start,end})=>r=>r.date>=start && r.date<=end;
let name = "A", posts = 0, failAds = false, validations = [];
const windows=[];
Object.assign(meta,{
  connected:()=>true, accounts:async()=>[{id:"11",name:"Test"}],accountInfo:async()=>({currency:"JPY",timezone_name:zone}),
  campaigns:async()=>[{id:"1",name}],adSets:async()=>[{id:"2",name:"Set"}],
  ads:async()=>{if(failAds) throw new Error("Missing ads");return [{id:"3",adset_id:"2",name:"Ad",created_time:yesterday+"T12:00:00Z",status:"ACTIVE",effective_status:"ACTIVE"},{id:"8",adset_id:"2",name:"Other",created_time:yesterday+"T12:00:00Z",effective_status:"ACTIVE"}];},
  insights:async(_id,p)=>{
    windows.push(p);
    return (p.level==="campaign" ? rows : [{...rows[0],ad_id:"3",actions:{}}]).filter(inside(p));
  },
  get:async()=>({data:[],status:"ACTIVE",promoted_object:{page_id:"9"}}),
  all:async path=>path.endsWith("/insights") ? [] : [{name:"Lost",id:"90"}],
  post:async path=>{
    posts++;
    assert.equal((await pool.query("SELECT status FROM ad_actions ORDER BY id DESC LIMIT 1")).rows[0].status,"sending");
    if(path.endsWith("/adcreatives")) return {id:"88"};
    throw Object.assign(new Error("Lost answer"),{sent:null});
  },
});
const empty = async()=>[];
Object.assign(google,{
  connected:()=>true,customers:async()=>["2".repeat(10)],accountInfo:async()=>({timeZone:zone}),
  search:async(_id,q)=>q.includes("FROM asset_group_asset") ? [{
    campaign:{id:"4",name:"B"},assetGroup:{id:"7"},assetGroupAsset:{fieldType:"YOUTUBE_VIDEO"},
    asset:{id:"8",type:"YOUTUBE_VIDEO",youtubeVideoAsset:{youtubeVideoId:"sample"}},
  }] : q.includes("FROM asset_group WHERE") && q.includes(today) ? [today,yesterday].map(date=>({
    campaign:{id:"4"},assetGroup:{id:"7"},segments:{date},metrics:{costMicros:"100",conversions:2},
  })) : q.includes("customer_client")?[{customerClient:{id:"2".repeat(10),manager:false}}]:[],
  campaigns:async()=>[{id:"4",name:"B",status:"ENABLED"}],
  adGroups:empty,ads:empty,keywords:empty,budgets:empty,campaignNegatives:empty,sharedNegatives:empty,
  conversionActions:empty,adGroupDays:empty,adDays:empty,searchTermDays:empty,landingPageDays:empty,
  conversionDays:empty,impressionShareDays:empty,
  campaignDays:async(_id,p)=>[{campaignId:"4",date:yesterday,cost:10,impressions:80,clicks:9,conversions:2}].filter(inside(p)),
  mutateResource:async(id,resource,ops,options)=>{ validations.push({id,resource,ops,...options});return {}; },
});
const deals=[
  {id:"5",properties:{createdate:yesterday,closedate:yesterday,hs_is_closed_won:"true",amount:"900",amount_in_home_currency:"120",
    hs_analytics_source:"PAID_SOCIAL",dealname:"<img> '",hs_v2_date_entered_qualifiedtobuy:yesterday,custom_tag:"ad"}},
  {id:"6",properties:{createdate:yesterday,hs_analytics_source:"PAID_SEARCH",amount:"45"}},
  {id:"9",properties:{createdate:yesterday,hs_is_closed_lost:"true",closedate:yesterday,amount:null,hs_analytics_source:"PAID_SEARCH"}},
];
const hubCalls=[];
global.fetch = async (url,init) => {
  const {host,pathname,searchParams}=new URL(url);
  if(host!=="api.hubapi.com"){ unexpected.push(host); throw new Error("External request"); }
  assert.equal(init.headers.authorization,"Bearer offline-test");
  const body=init.body && JSON.parse(init.body);
  const answer=results=>Response.json({results});
  if(pathname.includes("/properties/")) return answer([{name:"hs_analytics_first_url"},{name:"dealname"}]);
  if(pathname.includes("/associations/")) return answer(body.inputs.map(({id})=>({from:{id},to:[{toObjectId:7}]})));
  const object=pathname.split("/")[4];
  const properties=body?.properties || searchParams.get("properties").split(",");
  const since=body?.filterGroups[0].filters.find(f=>f.operator==="GTE")?.value;
  hubCalls.push({object,properties,since});
  const records=object==="contacts" ? [{id:"7",properties:{email:"private",hs_analytics_first_url:"https://example.org/?kw=test"}}] : deals;
  return answer(records.map(r=>({id:r.id,archived:false,properties:Object.fromEntries(
    Object.entries(r.properties).filter(([k])=>properties.includes(k)))})));
};
const {boot} = require("../src/server");

const request=require("./request");
const get=url=>request("GET",url);
const put=(url,data,status)=>request("PUT",url,data,{},status);
const post=(url,data,status)=>request("POST",url,data,{},status);
test("Local app",async t=>{
  t.after(async()=>{
    await pool.end();
    fs.rmSync(process.env.FILES_DIR,{recursive:true,force:true});
    assert.deepEqual(unexpected,[]);
  });
  await boot();
  await boot();
  const providers=(await get("/api/connections")).providers;
  assert.equal(providers.reddit.configured,false);
  assert.equal(providers.hubspot.ok,true);
  assert.ok(providers.hubspot.missingFields.includes("deals.hs_v2_date_entered_qualifiedtobuy"));
  assert.ok(!providers.hubspot.missingFields.includes("contacts.hs_analytics_first_url"));
  assert.deepEqual(providers.hubspot.accounts,[]);
  for(const source of ["meta","google"]){
    assert.equal(providers[source].ok,true,source);
    await post("/api/connections/"+source+"/account",{account:"999"},400);
    await post("/api/connections/"+source+"/account",{account:providers[source].accounts[0].id});
  }
  const settings="/api/config/sources";
  assert.match((await put(settings,{pauser:{bad:1}},400)).error,/bad/);
  await put(settings,{hubspot:{source_field:"x'; DROP TABLE launches"},meta:{conversion_action:"lead"}},400);
  await put(settings,{meta:{conversion_action:"lead"},pauser:{enabled:true},hubspot:{display:{utm_content:"custom_tag"}}});
  assert.equal((await pool.query("SELECT updated_by FROM app_config")).rows[0].updated_by,"user@example.org");
  const run=async()=>assert.deepEqual(await post("/api/sync"),{ok:true,errors:[]});
  await run();
  assert.equal(windows[0].start,sync.shift(today,-89));
  assert.equal((await get("/api/google/video-assets")).pmax[0].youtubeId,"sample");
  const inventory=await get("/api/google/pmax/assets?campaignId=4&from="+yesterday+"&to="+today);
  assert.equal(inventory.groups[0].metrics.costMicros,"200");
  assert.equal(inventory.assets[0].asset.id,"8");
  assert.equal(inventory.freshness.stale,false);
  assert.equal((await get("/api/config")).actions[0].volume,4);
  assert.deepEqual((await get("/api/overview?channel=meta")).totals,{spend:80,reach:800,freq:2,thankyou:4});
  assert.deepEqual((await get("/api/overview?channel=google")).totals,{spend:10,impressions:80,clicks:9,conversions:2});
  const roi=(await get("/api/roi?channel=meta")).roi;
  assert.deepEqual([roi.pipeline,roi.qualifiedPipeline,roi.revenue,roi.winRate],[120,120,120,1]);
  assert.equal((await get("/api/roi?channel=google&range=ytd")).roi.pipeline,45);
  assert.equal((await get("/api/deals?channel=meta")).deals[0].name,"<img> '");
  const [deal]=(await get("/api/deals?channel=meta")).deals;
  assert.equal(deal.amount,120);
  assert.match(roi.currencyWarning,/Set the HubSpot/);
  await put(settings,{hubspot_currency:"US"},400);
  await put(settings,{hubspot_currency:"usd"});
  const mixed=(await get("/api/roi?channel=meta")).roi;
  assert.equal(mixed.currency,"USD");
  assert.match(mixed.currencyWarning,/USD.*JPY/);
  assert.equal((await get("/api/deals?channel=meta")).deals[0].currency,"USD");
  await put(settings,{hubspot_currency:"JPY"});
  assert.equal((await get("/api/roi?channel=meta")).roi.currencyWarning,null);
  await put(settings,{hubspot:{qualified_date_field:"missing"}});
  assert.equal((await get("/api/roi?channel=meta")).roi.qualifiedDeals,null);
  assert.equal((await get("/api/deals?channel=meta")).qualifiedAvailable,false);
  await put(settings,{hubspot:{qualified_date_field:"hs_v2_date_entered_qualifiedtobuy"}});
  await pool.query("UPDATE sync_state SET first_day=$1 WHERE report='campaignDays'",[today]);
  for(const channel of ["google","meta"]) {
    const q="?range=ytd&channel="+channel;
    const overview=await get("/api/overview"+q);
    assert.equal(overview.totals.spend,channel==="meta"?20:0);
    const {roi}=await get("/api/roi"+q);
    assert.equal(roi.start,today);
    assert.deepEqual([roi.revenue,roi.pipelineDeals],[0,0]);
    assert.deepEqual((await get("/api/deals"+q)).deals,[]);
  }
  await pool.query("UPDATE sync_state SET first_day=$1 WHERE report='campaignDays'",[sync.shift(today,-89)]);
  assert.equal(deal.url,null);
  assert.equal(deal.utmContent,"ad");
  assert.equal((await get("/api/roi?channel=google")).roi.lostDeals,1);
  assert.ok(hubCalls.find(c=>c.object==="contacts").properties.includes("hs_analytics_first_url"));
  assert.ok(hubCalls.find(c=>c.object==="deals").properties.includes("custom_tag"));
  const crmRows=async report=>(await pool.query("SELECT data FROM synced WHERE source='hubspot' AND report=$1",[report])).rows;
  assert.deepEqual((await crmRows("deals"))[0].data.links,{contacts:["7"],companies:["7"]});
  assert.deepEqual((await crmRows("contacts"))[0].data.properties,{hs_analytics_first_url:"https://example.org/?kw=test"});
  await put(settings,{hubspot:{portal_id:"33"}});
  assert.match((await get("/api/deals?channel=meta")).deals[0].url,/contacts\/33\//);
  deals.pop();
  deals[1].properties.amount="46";
  const last=(await pool.query("SELECT last_success FROM sync_state WHERE report='deals'")).rows[0];
  assert.ok((await post("/api/sync",{source:"hubspot"})).ok);
  assert.equal(Number(hubCalls.filter(c=>c.object==="deals").at(-1).since),+new Date(last.last_success)-900000);
  assert.equal((await get("/api/roi?channel=google")).roi.pipeline,46);
  assert.equal((await crmRows("deals")).length,3);
  await pool.query("UPDATE sync_state SET last_full=last_full-interval '1 day' WHERE source='hubspot'");
  assert.ok((await post("/api/sync",{source:"hubspot"})).ok);
  assert.equal((await crmRows("deals")).length,2);
  assert.equal((await get("/api/roi?channel=google")).roi.lostDeals,0);
  await put("/api/config/core_automation",{campaigns:{"4":{label:"B",role:"core",negatives:true}}});
  assert.deepEqual((await require("../src/gcore").run({weekly:true})).errors,[]);
  const pauser=require("../src/pauser");
  assert.deepEqual((await pauser.preview()).decisions.map(d=>[d.adId,d.rule]),[["3","dead_clicks"]]);
  windows.length=0;
  rows.pop();name="Renamed";
  await run();await run();
  assert.equal(windows[0].start,sync.shift(today,-29));
  assert.equal((await get("/api/overview")).totals.spend,60);
  assert.equal((await pool.query("SELECT * FROM setting_changes")).rows.length,1);
  const key="creatives/test.png";
  await request("PUT","/api/uploads/"+key,Buffer.from("abcdef"),{"content-type":"image/png"});
  assert.equal(await request("GET","/api/storage/image?key="+key,null,{range:"bytes=1-3"},206),"bcd");
  await put("/api/uploads/private/token",{},400);
  const video="/api/uploads/creatives/test.mp4";
  const send=(query,bytes="")=>request("PUT",video+query,Buffer.from(bytes),{"content-type":"video/mp4"});
  const {id}=await send("?op=start");
  const part=await send("?op=part&id="+id+"&n=1","sample");
  await put(video+"?op=join&id="+id,{parts:[part]});
  assert.equal(await request("GET","/api/storage/image?key=creatives/test.mp4",null,{range:"bytes=3-5"},206),"ple");
  await request("PUT",video,Buffer.from("overwrite"),{"content-type":"video/mp4"},400);
  await request("PUT","/api/uploads/creatives/second.mp4",Buffer.from("stream"),{"content-type":"video/mp4"});
  assert.equal(await request("GET","/api/storage/image?key=creatives/second.mp4",null,{range:"bytes=1-3"},206),"tre");
  await put("/api/config/utm_registry",{adSets:{"2":{slug:"test"}}});
  const pkg={name:"Test",primaryText:"Text",link:"https://example.org",adSetId:"2",imageKey:key};
  const launch=(await post("/api/launch",pkg,201)).launch;
  const approve="/api/launch/"+launch.id+"/approve";
  const result=(await post(approve,{hash:launch.hash})).results[0];
  assert.ok(result.dryRun && result.payloads);
  await post(approve,{},409);
  await pool.query("INSERT INTO launches(channel,status,package,external_id) VALUES('meta','pushed',$1,'3')",
    [{results:[{target:"2",adSetId:"2",state:"ok",adId:"3",replaced:false}]}]);
  assert.equal((await get("/api/launched")).launched[0].liveStatus,"ACTIVE");
  const g=require("../src/google");
  const lookup=require("../src/research").lookup;
  google.keywordIdeas=async(id,options)=>{
    assert.equal(id,"2".repeat(10));
    assert.deepEqual(options,{url:undefined,keywords:["query"],language:"1000",locations:["2840"],limit:100});
    return [{keyword:"query",searches:42,competition:"HIGH",lowBid:1,highBid:3}];
  };
  const research=()=>lookup("keyword_ideas/live",{keywords:["query"]});
  assert.deepEqual((await research()).tasks[0].result[0],
    {keyword:"query",searches:42,search_volume:42,competition:"HIGH",lowBid:1,highBid:3});
  google.keywordIdeas=empty;
  ai.runFirst=async(routes,{budget})=>{
    assert.equal(budget.limit,0.1);
    assert.ok(routes.length && routes.every(r=>r.provider==="dataforseo"));
    budget.usd+=0.02;
    return {output:{items:[{keyword:"test"}]},usd:0.02};
  };
  assert.equal((await research()).cost,0.02);
  assert.equal((await get("/api/config")).runs[0].usd,0.02);
  process.env.DAILY_LIMIT_USD="0.01";
  await assert.rejects(research(),/Daily spending/);
  process.env.DAILY_LIMIT_USD="5";
  const change=()=>g.post("googleAds:mutate",{mutateOperations:[{campaignOperation:{}}],validateOnly:false});
  await put(settings,{writes_enabled:true});
  await put("/api/config/client",{writes:{enabled:true}},400);
  await put("/api/config/client",{display_name:"Test",product_one_liner:"Example",relevance:{product_context:"Example"},
    promotion:{landing_page_url:"https://example.org/",headline_pool:["A","B"],descriptions:["C","D"]},
    campaigns:{testing_campaign_id:"4"},writes:{enabled:true}});
  const program=await get("/api/gads-agent/program");
  assert.equal(program.available,true);
  assert.deepEqual(program.errors||[],[]);
  await get("/api/gads-agent/digest");
  assert.equal((await get("/api/meta/adsets")).adsets[0].id,"2");
  assert.equal((await get("/api/google/campaigns")).campaigns[0].name,"B");
  assert.equal(program.campaigns.testing.totals.cost,10);
  assert.equal((await get("/api/gads-agent/overview")).reports.error,null);
  assert.ok((await require("../src/meta").setAdStatus("3","PAUSED")).dryRun);
  await change();
  await put(settings,{writes_enabled:false});
  await put("/api/config/client",{writes:{enabled:false}});
  process.env.ACTUATOR_LIVE="true";
  assert.ok((await require("../src/meta").setAdStatus("3","PAUSED")).dryRun);
  await change();
  assert.deepEqual(validations.map(v=>v.validateOnly),[true,true]);
  assert.ok((await pauser.run()).decisions.every(r=>r.dryRun));
  process.env.PAUSER_LIVE="true";
  failAds=true;
  assert.equal((await post("/api/sync",{source:"meta"})).ok,false);
  assert.ok((await pauser.run()).totals.dataStale);
  assert.equal((await get("/api/launched")).launched[0].liveStatus,null);
  failAds=false;
  assert.ok((await post("/api/launched/refresh")).ok);
  assert.equal((await get("/api/launched")).launched[0].liveStatus,"ACTIVE");
  await run();
  await pool.query("UPDATE sync_state SET last_success=now()-interval '13 hours' WHERE report='adDays' AND source='meta'");
  assert.ok((await pauser.run()).totals.dataStale);
  assert.equal(posts,0);
  await run();
  await put(settings,{writes_enabled:true});
  const create=()=>require("../src/meta").createCreativeAndAd({acct:"act_11",spec:{name:"New"},name:"Lost",adSetId:"2",status:"PAUSED"});
  await assert.rejects(create,/Unknown result/);
  await assert.rejects(create,/pending or unknown/);
  assert.equal(posts,2);
  const lost=(await get("/api/actions"))[0];
  assert.equal(lost.status,"unknown");
  assert.deepEqual(lost.result.matches,["90"]);
  await exclusive("google-agent",async()=>{
    assert.equal((await get("/api/busy")).busy,true);
    await assert.rejects(exclusive("google-agent",async()=>{}),/already running/);
  });
  await checkAgent();
  let round=0;
  ai.llm=async({messages},{budget})=>{
    budget.usd+=0.01;
    if(++round===1)return {usage:{prompt_tokens:1000},choices:[{message:{tool_calls:[{id:"1",function:{name:"get_scoreboard",arguments:JSON.stringify({windows:[7],groupBy:"campaign"})}}]}}]};
    assert.equal(JSON.parse(messages.at(-1).content).rows[0].spend,10);
    return {usage:{prompt_tokens:1000},choices:[{message:{content:"Complete"}}]};
  };
  await pool.query("INSERT INTO google_ads_runs(id,client_key,dry_run,status) VALUES('lost','default',true,'running')");
  await pool.query("INSERT INTO paid_runs(kind,reserved) VALUES('agent',0.5)");
  const reviewed=await post("/api/gads-agent/run");
  assert.equal(reviewed.status,"succeeded",reviewed.report);
  assert.equal(round,2);
  assert.equal((await get("/api/config")).runs[0].usd,0.02);
  const history=await get("/api/gads-agent/sessions");
  assert.equal(history.runs.length,2);
  assert.equal(history.runs.find(r=>r.id==="lost").status,"failed");
  assert.equal((await pool.query("SELECT usd FROM paid_runs WHERE kind='agent' AND status='failed'")).rows[0].usd,0.5);
  assert.equal(posts,2);
  await post("/api/actions/"+lost.id+"/review",{status:"applied"});
  meta.get=async()=>({account_id:"11",status:"PAUSED"});
  await assert.rejects(require("../src/meta").setAdStatus("3","PAUSED"),/Unknown result/);
  assert.equal(posts,3);
  const status=(await get("/api/actions"))[0];
  assert.equal(status.status,"unknown");
  assert.equal(status.result.current.status,"PAUSED");
  await assert.rejects(require("../src/meta").setAdStatus("3","PAUSED"),/pending or unknown/);
  assert.equal(posts,3);
  await put("/api/config/client",{writes:{enabled:true}});
  let attempts=0;
  google.mutateResource=async()=>{attempts++;throw Object.assign(new Error("Lost"),{sent:null})};
  await assert.rejects(change(),/Unknown result/);
  await assert.rejects(change(),/pending or unknown/);
  assert.equal(attempts,1);
  meta.accounts=async()=>[{id:"12"}];
  await post("/api/connections/meta/account",{account:"act_12"});
  const health=await get("/health");
  assert.equal(health.manual,false);
  assert.equal(health.pauser.armed,false);
  meta.accounts=async()=>[{id:"11"}];
  await post("/api/connections/meta/account",{account:"act_11"});
  assert.equal((await sync.freshness("meta")).stale,true);
  meta.accountInfo=async()=>{throw new Error("Denied")};
  assert.equal((await sync.run("meta")).ok,false);
  assert.equal((await sync.freshness("meta")).error,"Account check failed");
  assert.deepEqual(unexpected,[]);
});

async function checkAgent(){
  const {tsImport}=require("tsx/esm/api");
  const load=file=>tsImport("../google-ads/core/google-ads/"+file+".ts",__filename);
  const {review}=await load("agent");
  const {sampleClient}=await load("test/fixtures");
  const {withRun}=require("../src/paid");
  let steps=0,stop=true;
  ai.llm=async({messages,tools},{budget})=>{
    steps++;
    assert.ok(budget);
    if(steps>1) assert.match(messages.at(-1).content,/bad_key/);
    const message=steps===2 && stop ? {content:"Done"} : {tool_calls:[{id:"call",function:{
      name:tools[0].function.name,arguments:'{"bad_key":true}'}}]};
    return {choices:[{message}]};
  };
  const run=()=>withRun("test",1,()=>review({client:sampleClient()},"Review"));
  assert.equal((await run()).text,"Done");
  assert.equal(steps,2);
  steps=0;stop=false;
  assert.equal((await run()).error,true);
  assert.equal(steps,24);
  assert.equal((await pool.query("SELECT * FROM paid_runs WHERE kind='test' AND usd>0")).rows.length,2);
}
