"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
delete process.env.DATABASE_URL;
delete process.env.FILES_URL;
process.env.FILES_DIR=fs.mkdtempSync("./test/review-");
process.env.ACTUATOR_LIVE="true";
process.env.META_AD_ACCOUNT_ID="11";
process.env.REDDIT_AD_ACCOUNT_ID="t2_test";
const request=require("./request");
const {pool}=require("../src/database");
const db=require("../src/db");
const api=require("../src/meta");
const actions=require("../src/actions");
const storage=require("../src/storage");
const {meta}=require("../src/platforms");
const empty=async()=>[];
const uploads=[];
Object.assign(meta,{connected:()=>true,accountInfo:async()=>({timezone_name:"UTC",currency:"JPY"}),
  campaigns:empty,adSets:empty,ads:empty,insights:empty,all:empty,
  get:async()=>({account_id:"11",status:{video_status:"ready"}}),
  post:async(path,b)=>{assert.match(path,/advideos$/);uploads.push(b.file_url);return {id:String(500+uploads.length)};}});
const path=l=>"/api/launch/"+l.id;
const approve=(l,status=200)=>request("POST",path(l)+"/approve",{hash:l.hash},{},status);
const post=(url,b,status)=>request("POST",url,b,{},status);
const link="https://example.org";
const pkg={link,name:"ad",primaryText:"seen",adSetId:"1"};
const stage=p=>db.createLaunch({channel:"meta",adSetId:"1",package:{...pkg,...p}});
global.fetch=async()=>{throw Error("Unexpected network");};

test("Approval and delivery",async t=>{
  t.after(async()=>{await pool.end();fs.rmSync(process.env.FILES_DIR,{recursive:true});});
  await require("../src/server").boot();
  await require("../src/config_store").update("sources",{writes_enabled:true,brand:{banned_paths:["/blocked"]}},"tester");
  await require("../src/sync").prepare("meta");
  await t.test("Only a ready upload of this exact video can be reused on retry",async t=>{
    t.mock.method(storage,"shared",(key,fn)=>fn(link+"/"+key));
    const old="creatives/old.mp4", key="creatives/new.mp4";
    for (const k of [old,key]) await storage.putObject(k,Buffer.from(k),"video/mp4");
    const l=await stage({videoKeys:{square:old},metaVideos:{square:{id:"1",key:old,state:"ready"}},videoCheck:{ok:true}});
    await db.transition(l.id,["pending_approval"],"rejected");
    const retry=await db.createRetry(l.id,{patch:{videoKeys:{square:key}}});
    const p=retry.package;
    assert.ok(!p.videoCheck);
    p.metaVideos=await api.prepareVideos(p);
    assert.deepEqual(uploads,[link+"/"+key]);
    assert.equal(p.metaVideos.square.id,"501");
    assert.equal(p.metaVideos.square.key,key);
    await api.prepareVideos(p);
    assert.equal(uploads.length,1);
    p.metaVideos.square.state="error";
    assert.equal((await api.prepareVideos(p)).square.id,"502");
  });
  await t.test("Account minor units apply to both Meta limits",()=>{
    for (const currency of ["JPY","KRW","USD"]) {
      const factor=currency==="USD"?100:1;
      assert.deepEqual(api.spendPatch({currency,dailySpendCap:5000,dailyMinSpend:200}),
        {daily_spend_cap:5000*factor,daily_min_spend_target:200*factor});
    }
    assert.throws(()=>api.spendPatch({currency:"XYZ",dailySpendCap:1}));
    for (const cap of [0,0.1,"1,20",true]) assert.throws(()=>api.spendPatch({currency:"JPY",dailySpendCap:cap}));
  });
  await t.test("Stale cards, edits during delivery and late reject/delete cannot produce another ad",async t=>{
    const started=Promise.withResolvers(),finish=Promise.withResolvers();
    const calls=[];
    t.mock.method(api,"createAd",async p=>{calls.push(p);started.resolve();await finish.promise;return {adId:"111"};});
    await post("/api/launch",{...pkg,link:link+"/blocked#ok"},400);
    const {launch:l}=await post("/api/launch",pkg,201);
    const {launch:edited}=await request("PATCH",path(l),{primaryText:"saved",link:link+"/other"});
    await approve(l,409);
    await post(path(l)+"/approve",{},409);
    assert.equal(calls.length,0);
    const running=approve(edited);
    await started.promise;
    async function conflict(){
      await post(path(l)+"/reject",{},409);
      await request("DELETE",path(l),{},{},409);
      await post(path(l)+"/retry",{},409);
    }
    try {
      await conflict();
      await request("PATCH",path(l),{primaryText:"late"},{},409);
      await actions.recover();
      assert.equal((await db.getLaunch(l.id)).status,"pushing");
    } finally {finish.resolve();}
    assert.equal((await running).launch.status,"pushed");
    await conflict();
    assert.equal(calls.length,1);
    assert.equal(calls[0].primaryText,"saved");
    assert.equal(calls[0].link,link+"/other");
  });
  await t.test("Each replaced target is paused after retrying a revision, with failures visible",async t=>{
    let i=0,fail=false;
    t.mock.method(api,"createAd",async()=>{if(fail) throw Error("Rate limited");return {adId:String(++i)};});
    const paused=[];
    t.mock.method(api,"setAdStatus",async(id,status)=>{paused.push([id,status]);if(id==="2") throw Error("Refused");return {};});
    const p=await stage({targets:[{adSetId:"1"},{adSetId:"2"}]});
    await approve(p);
    const revision=await db.createRevision(p.id,{primaryText:"new"});
    fail=true;
    await approve(revision,502);
    fail=false;
    const retry=await db.createRetry(revision.id);
    assert.equal(retry.parent_id,p.id);
    const out=await approve(retry);
    assert.deepEqual(paused,[["1","PAUSED"],["2","PAUSED"]]);
    assert.match(out.warning,/Refused/);
    assert.equal((await db.getLaunch(retry.id)).error,out.warning);
  });
  await t.test("New image URLs replace old keys at staging and the hash is checked again",async t=>{
    t.mock.method(require("../src/safe_fetch"),"safeFetchImage",async()=>({body:Buffer.from("seen"),contentType:"image/png"}));
    const l=await stage({imageUrl:link+"/image",imageKey:"creatives/old.png"});
    assert.ok(!l.package.imageUrl && l.package.imageKey!=="creatives/old.png");
    assert.equal(l.package.files[l.package.imageKey].length,64);
    await storage.putObject(l.package.imageKey,Buffer.from("changed"),"image/png");
    assert.match((await approve(l,409)).error,/Media changed/);
  });
  await t.test("Lost and interrupted launches are reviewed, never retried",async t=>{
    t.mock.method(api,"createAd",async()=>actions.send("meta","act_11","manual","act_11/ads",{},async()=>{throw Object.assign(Error("Lost"),{sent:null});}));
    for (const crash of [false,true]) {
      const l=await stage({});
      if (crash) {
        await db.transition(l.id,["pending_approval"],"pushing",{hash:l.hash});
        await actions.recover();
      } else await approve(l,502);
      assert.equal((await db.getLaunch(l.id)).status,"unknown");
      await post(path(l)+"/retry",{},409);
      const {rows:[a]}=await pool.query("SELECT id FROM ad_actions WHERE launch_id=$1 AND status='unknown'",[l.id]);
      await post("/api/actions/"+a.id+"/review",{status:"applied",adId:"999"});
      const done=await db.getLaunch(l.id);
      assert.equal(done.external_id,"999");
      assert.equal(done.status,"pushed");
      await post(path(l)+"/retry",{},409);
    }
  });
  const three=[1,2,3].map(id=>({adSetId:String(id)}));
  const lose=edge=>actions.send("meta","act_11","manual","act_11/"+edge,{},async()=>{throw Object.assign(Error("Lost"),{sent:null});});
  const review=async(l,answer,code=200)=>{
    const {rows:[a]}=await pool.query("SELECT id FROM ad_actions WHERE launch_id=$1 AND status='unknown'",[l.id]);
    return post("/api/actions/"+a.id+"/review",answer,code);
  };
  await t.test("An applied revision reviewed after a lost ad reply pauses its old ad",async t=>{
    const paused=[];
    t.mock.method(api,"setAdStatus",async id=>{paused.push(id);return {};});
    let first=true;
    t.mock.method(api,"createAd",async()=>first?{adId:"751"}:lose("ads"));
    const parent=await stage({});
    await approve(parent);
    first=false;
    const revision=await db.createRevision(parent.id,{headline:"new"});
    await approve(revision,502);
    await review(revision,{status:"applied",adId:"752"});
    assert.deepEqual(paused,["751"]);
    assert.equal((await db.getLaunch(parent.id)).status,"superseded");
  });
  await t.test("Reviewing media or a creative never claims an ad was created",async t=>{
    let edge;
    t.mock.method(api,"createAd",()=>lose(edge));
    for(edge of ["adimages","advideos","adcreatives"]){
      const l=await stage({targets:three});
      await approve(l,502);
      await review(l,{status:"applied"});
      const done=await db.getLaunch(l.id);
      assert.equal(done.status,"failed");
      assert.deepEqual(done.package.results.map(r=>r.state),["failed","not_sent","not_sent"]);
      assert.deepEqual((await db.createRetry(l.id)).package.targets,three);
    }
  });
  await t.test("A reviewed create needs an id and keeps every unattempted target",async t=>{
    t.mock.method(api,"createAd",()=>lose("ads"));
    const l=await stage({targets:three});
    await approve(l,502);
    await review(l,{status:"applied"},400);
    await review(l,{status:"applied",adId:"755"});
    const done=await db.getLaunch(l.id);
    assert.equal(done.status,"pushed");
    assert.match(done.error,/partial:.*Not sent/i);
    await post(path(l)+"/retry",{adSets:[three[0]]},409);
    assert.deepEqual((await post(path(l)+"/retry",{},201)).launch.package.targets,three.slice(1));
  });
  await t.test("A partial revision can finish only the missing target",async t=>{
    let next=800,blocked=false;
    const pauses=[];
    t.mock.method(api,"setAdStatus",async id=>{pauses.push(id);return {};});
    t.mock.method(api,"createAd",async p=>{
      if(blocked && p.adSetId==="2") throw Error("Limit");
      return {adId:String(++next)};
    });
    const parent=await stage({targets:three});
    await approve(parent);
    const rev=await db.createRevision(parent.id,{headline:"changed"});
    blocked=true;
    await approve(rev);
    assert.deepEqual(pauses,["801","803"]);
    const retry=(await post(path(rev)+"/retry",{scope:"all"},201)).launch;
    assert.equal(retry.parent_id,parent.id);
    assert.deepEqual(retry.package.targets,[three[1]]);
    assert.deepEqual((await db.createRevision(parent.id,{})).package.targets,[three[1]]);
    blocked=false;
    await approve(retry);
    assert.deepEqual(pauses,["801","803","802"]);
    assert.equal((await db.getLaunch(parent.id)).status,"superseded");
  });
  await t.test("Missing Meta objects keep their days even with stale or racing lists",async t=>{
    const sync=require("../src/sync"),day=sync.today("UTC"),prior=sync.shift(day,-1);
    let mode="first";
    t.mock.method(meta,"campaigns",async()=>[{id:"1"}]);
    t.mock.method(meta,"adSets",async()=>[{id:"4"}]);
    t.mock.method(meta,"ads",async()=>{if(mode==="failed") throw Error("List failed");return [{id:"2"}];});
    const row={ad_id:"2",adset_id:"4",campaign_id:"1",spend:20};
    const entries=()=>pool.query("SELECT day::text,data FROM synced WHERE report='adDays' AND data->>'ad_id'='2' ORDER BY day").then(x=>x.rows);
    t.mock.method(meta,"insights",async(id,p)=>{
      if(p.level!=="ad" || p.end!==day || mode==="missing" || mode==="archive") return [];
      return (mode==="first"?[prior,day]:[day]).map(date=>({...row,date,actions:{lead:1}}));
    });
    t.mock.method(meta,"all",async(path,p)=>mode==="archive" && p.level==="ad" && p.time_range.until===day ?
      [{...row,date_start:day,actions:[{action_type:"lead",value:"5"}]}]:[]);
    await sync.prepare("meta");
    const initial=await entries();
    assert.equal(initial.length,2);
    mode="missing";
    await sync.prepare("meta");
    assert.deepEqual(await entries(),initial);
    mode="failed";
    await assert.rejects(sync.prepare("meta"),/List failed/);
    assert.deepEqual(await entries(),initial);
    mode="archive";
    await sync.prepare("meta");
    const late=await entries();
    assert.equal(late.length,1);
    assert.equal(late[0].data.actions.lead,5);
  });
  await t.test("Crash after recording a replacement completes the old pause once",async t=>{
    const paused=[];
    t.mock.method(api,"setAdStatus",async id=>{paused.push(id);return {};});
    t.mock.method(api,"createAd",async()=>({adId:"880"}));
    const parent=await stage({});
    await approve(parent);
    const rev=await db.createRevision(parent.id,{primaryText:"replacement"});
    const results=rev.package.results;
    Object.assign(results[0],{state:"ok",adId:"881"});
    await db.transition(rev.id,["pending_approval"],"pushing",{hash:rev.hash,results});
    await actions.recover();
    await actions.recover();
    assert.deepEqual(paused,["880"]);
    assert.equal((await db.getLaunch(rev.id)).external_id,"881");
  });
  await t.test("Two interrupted launches can both be reviewed on one account",async()=>{
    const interrupted=[await stage({}),await stage({})];
    for(const l of interrupted) await db.transition(l.id,["pending_approval"],"pushing",{hash:l.hash});
    const reviews=(await request("GET","/api/actions")).filter(r=>interrupted.some(l=>l.id===r.launch_id));
    assert.equal(reviews.length,2);
    assert.equal(reviews.filter(r=>String(r.id).startsWith("launch-")).length,1);
    for (const row of reviews) {
      await post("/api/actions/"+row.id+"/review",{status:"applied",adId:"88"+row.launch_id});
      assert.equal((await db.getLaunch(row.launch_id)).external_id,"88"+row.launch_id);
    }
  });
  await t.test("A dry run can be queued for fresh approval",async t=>{
    t.mock.method(api,"createAd",async()=>({dryRun:true,payloads:{}}));
    const l=await stage({targets:three});
    assert.equal((await approve(l)).launch.status,"approved");
    const next=await post(path(l)+"/retry",{},201);
    assert.equal(next.launch.status,"pending_approval");
    assert.deepEqual(next.launch.package.targets,three);
    assert.ok(next.launch.package.results.every(r=>r.state==="not_sent" && !r.dryRun));
  });
  await t.test("Copy review keeps missing clone targets and repairs only those ads",async t=>{
    const l=await stage({type:"clone_adset",sourceTargeting:{},sourceAdSetId:"1",adIds:["31","32"]});
    t.mock.method(api,"duplicateAdSet",async()=>{
      await actions.track({targetId:"31"},()=>actions.send("meta","act_11","manual","31/copies",{},async()=>{
        throw Object.assign(Error("Lost"),{sent:null});
      })).catch(e=>assert.equal(e.sent,null));
      return {adId:"40",createdAdIds:[],adErrors:[{unknown:true,sourceAdId:"31",error:"Lost"}]};
    });
    await approve(l,502);
    await review(l,{status:"applied",adId:"41"});
    const partial=await db.getLaunch(l.id);
    assert.equal(partial.status,"pushed");
    assert.match(partial.error,/32.*Not sent/);
    t.mock.method(api,"copyMissingAds",async(ids,container)=>{
      assert.deepEqual(ids,["32"]);
      assert.equal(container,"40");
      return {createdAdIds:["42"],copies:[{sourceAdId:"32",adId:"42"}]};
    });
    const out=await post(path(l)+"/copy-missing-ads",{});
    assert.equal(out.launch.error,null);
    assert.deepEqual(require("../src/launches").ads(out.launch).map(a=>a.adId),["41","42"]);
  });
  await t.test("Meta clone controls include its new ad set and clone copy cannot be revised",async t=>{
    t.mock.method(api,"duplicateAdSet",async()=>({adId:"42",adSetId:"42",createdAdIds:["43"],copies:[{sourceAdId:"21",adId:"43"}],dryRun:false}));
    const p=await stage({type:"clone_adset",sourceTargeting:{},sourceAdSetId:"1",adIds:["21"]});
    const {launch}=await approve(p);
    assert.equal(launch.ad_set_id,"42");
    const calls=[];
    t.mock.method(api,"setAdStatus",async(id,status)=>{calls.push([id,status]);return {};});
    await post(path(p)+"/resume",{});
    await post(path(p)+"/pause",{});
    assert.deepEqual(calls,[["43","ACTIVE"],["42","ACTIVE"],["42","PAUSED"],["43","PAUSED"]]);
    await post(path(p)+"/revise",{headline:"changed"},409);
  });

  await t.test("A record entry can be deleted. Bad stored fields leave health and valid stored fields available",async()=>{
    const config=require("../src/config_store");
    const landing=val=>config.update("client",{landing_pages:{by_ad_group:{"1":val}}},"test");
    await landing(link);
    await landing(null);
    assert.deepEqual(config.get("client").landing_pages.by_ad_group,{});
    await pool.query(`UPDATE app_config SET value=value || '{"bad":true,"hubspot_currency":"invalid",
      "hubspot":{"portal_id":"12345"},"meta":{"conversion_action":"lead"},"pauser":{"enabled":true}}' WHERE name='sources'`);
    await config.refresh(true);
    const response=await request("GET","/api/config");
    assert.match(response.warnings.sources,/template/);
    assert.match(response.warnings.sources,/bad/);
    assert.match(response.warnings.sources,/hubspot_currency/);
    assert.equal(response.sources.hubspot_currency,"");
    assert.equal((await request("GET","/health")).ok,true);
    assert.equal(config.get("sources").writes_enabled,true);
    assert.equal(actions.live("manual"),false);
    await config.update("sources",{writes_enabled:true},"test");
    assert.equal(actions.live("manual"),true);
    const latest=config.get("sources");
    assert.equal(latest.hubspot.portal_id,"12345");
    assert.equal(latest.meta.conversion_action,"lead");
    assert.equal(latest.pauser.enabled,true);
  });

  await t.test("First import includes archives once and later omissions preserve retired spend",async t=>{
    const sync=require("../src/sync"),day=sync.today("UTC");
    await pool.query("DELETE FROM sync_state WHERE source='meta'");
    let archived=false;
    const fields=new Set();
    t.mock.method(meta,"campaigns",async()=>archived?[]:[{id:"1"}]);
    t.mock.method(meta,"ads",async()=>[{id:"2"},{id:"3"}]);
    t.mock.method(meta,"adSets",async()=>archived?[]:[{id:"4"}]);
    const row=level=>({campaign_id:"1",spend:15,...(level==="ad"?{ad_id:"2",adset_id:"4"}:{})});
    t.mock.method(meta,"all",async(path,p)=>{
      const filter=p.filtering[0];
      fields.add(filter.field);
      assert.deepEqual(filter.value,["ARCHIVED"]);
      if(p.time_range.until!==day) return [];
      return [row(p.level),{ad_id:"7",campaign_id:"6",spend:10}].map(r=>({...r,date_start:day}));
    });
    t.mock.method(meta,"insights",async(id,p)=>archived||p.end!==day?[]:[{...row(p.level),date:day}]);
    for(const retired of [false,true]) {
      archived=retired;
      await sync.prepare("meta");
      for(const report of ["campaignDays","adDays"]) {
        const {rows}=await pool.query("SELECT sum((data->>'spend')::int)::int spend FROM synced WHERE report=$1",[report]);
        assert.equal(rows[0].spend,25);
      }
    }
    assert.deepEqual([...fields].sort(),["ad.effective_status","campaign.effective_status"]);
  });

  await t.test("An existing preview link survives an edit",async()=>{
    const files=require("@app/client/files");
    const key="creatives/shared.png";
    const record="shared/"+key+".json";
    const url=link+"/shared";
    await files.put(record,Buffer.from(JSON.stringify({url,until:Date.now()+172800000})));
    assert.equal(await storage.shared(key,async url=>url),url);
    assert.ok(await files.get(record));
  });

  await t.test("A core apply becomes unknown only after its lease ends",async()=>{
    const {exclusive}=require("../src/database");
    const {rows:[row]}=await pool.query(`WITH r AS (INSERT INTO gcore_runs(batch_key) VALUES('test') RETURNING id)
      INSERT INTO gcore_negatives(run_id,campaign_id,term,match_type,klass,reason,status)
      SELECT id,'1','term','EXACT','junk','test','applying' FROM r RETURNING id`);
    const status=async()=>(await pool.query("SELECT status FROM gcore_negatives WHERE id=$1",[row.id])).rows[0].status;
    await exclusive("core-apply",async()=>{
      await actions.recover();
      assert.equal(await status(),"applying");
    });
    await actions.recover();
    assert.equal(await status(),"pending");
    await pool.query("UPDATE gcore_negatives SET status='applying' WHERE id=$1",[row.id]);
    await pool.query("INSERT INTO ad_actions(source,account,scope,path,status,negative_id) VALUES('google','1','core','mutate','applied',$1)",[row.id]);
    await actions.recover();
    assert.equal(await status(),"unknown");
    const reviewId="negative-"+row.id;
    assert.ok((await request("GET","/api/actions")).some(a=>a.id===reviewId));
    await post("/api/actions/"+reviewId+"/review",{status:"applied"});
    assert.equal(await status(),"applied");
  });

  await t.test("Reddit needs account ownership, an approved body and a token before sending",async t=>{
    const p={method:"POST",path:"/ad_accounts/t2_test/ads",body:{name:"one"}};
    const calls=[];
    let code=200,token=false;
    t.mock.method(require("../src/reddit"),"accessToken",async()=>{if(!token)throw Error("Reconnect");return "test";});
    t.mock.method(global,"fetch",async(url,init)=>{
      assert.equal(new URL(url).host,"ads-api.reddit.com");
      if(init.method==="GET") return Response.json({data:{ad_account_id:"t2_other"}});
      calls.push([init.method,new URL(url).pathname,JSON.parse(init.body)]);
      return Response.json({data:{id:"123"}},{status:code});
    });
    await post("/api/launch",{...pkg,channel:"other"},400);
    for (const path of ["/ad_accounts/t2_other/ads","/ad_accounts/t2_test/../other"]) await post("/api/reddit/call",{...p,path},400);
    const {launch:l}=await post("/api/reddit/call",p,201);
    assert.equal(l.channel,"reddit");
    assert.deepEqual(l.package.body,p.body);
    await approve(l,502);
    assert.equal((await pool.query("SELECT * FROM ad_actions WHERE source='reddit'")).rows.length,0);
    token=true;
    await post("/api/reddit/call",{...p,path:"/ads/123"},400);
    const staged=async()=> (await post("/api/launch",{channel:"reddit",...p},201)).launch;
    const next=await staged();
    await approve({...next,hash:"stale"},409);
    assert.equal(calls.length,0);
    await approve(next);
    assert.deepEqual(calls,[["POST","/api/v3"+p.path,p.body]]);
    for(code of [408,409]){
      const other=await staged();
      await approve(other,502);
      const {rows:[a]}=await pool.query("SELECT * FROM ad_actions WHERE launch_id=$1",[other.id]);
      assert.equal(a.status,"unknown");
      await actions.review(a.id,{status:"failed"},"tester");
    }
  });
});

test("Unsaved fields block approval. Setup uses existing page elements",async()=>{
  const page=fs.readFileSync("public/index.html","utf8");
  const code=page.slice(page.indexOf("  async function act(id"),page.indexOf("  // Retry only the ads"));
  let warning;
  await vm.runInNewContext(code+";act(1,'approve')",{document:{querySelector:()=>({dataset:{hash:"x",saved:"{}"}})},
    fields:()=>({headline:"changed"}),alert:s=>warning=s});
  assert.match(warning,/Save edits/);
  for (const [,id] of page.split('async function loadGASetup()')[1].split('\n  }')[0].matchAll(/getElementById\(["']([\w-]+)["']\)/g)) assert.ok(page.includes('id="'+id+'"'),id);
});

test("The approval message shows the created ids and status",async()=>{
  const page=fs.readFileSync("public/index.html","utf8");
  const code=page.slice(page.indexOf("  async function act(id"),page.indexOf("  // Retry only the ads"));
  for (const paused of [true,false]) {
    const messages=[];
    await vm.runInNewContext(code+";act(1,'approve')",{
      document:{querySelector:()=>({dataset:{hash:"seen",channel:"meta",saved:"{}"},querySelectorAll:()=>[]})},
      fields:()=>({}),alert:s=>messages.push(s),limProblems:()=>[],confirm:()=>true,loadApprovals:()=>{},
      fetch:async(url,opts)=>{
        assert.equal(JSON.parse(opts.body).hash,"seen");
        return Response.json({launch:{external_id:"21,22",package:{paused}}});
      },
    });
    assert.match(messages[0],paused?/PAUSED.*21,22/:/LIVE.*21,22/);
  }
});

test("HubSpot amounts use their own currency and both comparisons require a match",async()=>{
  const page=fs.readFileSync("public/index.html","utf8");
  const code=page.slice(page.indexOf("  const homeAmount="),page.indexOf("  async function loadDeals()"));
  const elements={};
  for (const currency of ["USD",null,"EUR"]) {
    const roi={currency,currencyWarning:currency==="EUR"?null:"Check currency",revenue:40,qualifiedDeals:2};
    await vm.runInNewContext(code+";loadRoi(20)",{
      document:{getElementById:id=>elements[id]??={}},state:{channel:"google",range:"30d"},
      esc:String,int:Number,usd:n=>"EUR "+n,fetch:async()=>Response.json({roi}),
    });
    const html=elements.roiTiles.innerHTML;
    assert.ok(html.includes((currency||"Currency unknown")+" 40"));
    if(currency==="EUR"){
      assert.match(html,/2\.0x/);
      assert.match(html,/EUR 10/);
    } else {
      assert.equal(html.split("Check currency").length,3);
      assert.doesNotMatch(html,/2\.0x|EUR 10/);
    }
  }
});
