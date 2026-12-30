"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
delete process.env.DATABASE_URL;
process.env.META_AD_ACCOUNT_ID="11";
process.env.ACTUATOR_LIVE="true";
process.env.PAUSER_LIVE="true";
global.fetch = async () => { throw Error("Unexpected network request"); };
const {pool} = require("../src/database");
const {meta} = require("../src/platforms");
const sync = require("../src/sync");
const config = require("../src/config_store");
const pauser = require("../src/pauser");

const zone = "America/Los_Angeles";
const today = sync.today(zone);
const ago = n => sync.shift(today,-n);
const ad = (id,name,created) => ({id,name,adset_id:"1",effective_status:"ACTIVE",created_time:created});
const ads = [
  ad("1","Old",ago(110)+"T12:00:00Z"),
  ad("2","Recent",ago(10)+"T12:00:00Z"),
  ad("3","New",today+"T12:00:00Z"),
  ad("4","No date"),
  ad("5","Before midnight",ago(89)+"T01:00:00Z"),
];
const insights = [
  {ad_id:"1",date:ago(100),spend:100,actions:{lead:1}},
  {ad_id:"1",date:ago(1),spend:80,impressions:2000,inline_link_clicks:0,actions:{}},
  {ad_id:"2",date:ago(1),spend:60,impressions:200,inline_link_clicks:4,actions:{}},
  {ad_id:"99",ad_name:"Recent",date:ago(101),spend:970,actions:{}},
];
let windows=[], failDay=null, writes=0;
Object.assign(meta,{
  all:async()=>[],
  connected:()=>true,
  accounts:async()=>[{id:"11"},{id:"22"}],
  accountInfo:async()=>({timezone_name:zone}),
  campaigns:async()=>[], adSets:async()=>[{id:"1",name:"Test"}],ads:async()=>ads,
  insights:async(id,range)=>{
    windows.push(range);
    const contains = day=>day>=range.start && day<=range.end;
    if(range.level!=="ad") return [{campaign_id:"9",date:range.start,actions:{lead:1}}];
    if(failDay && contains(failDay)) throw Error("Missing period");
    return insights.filter(i=>contains(i.date));
  },
  get:async()=>({status:"ACTIVE",account_id:"22"}),
  post:async()=>{writes++;return {success:true};},
});
const save = patch=>config.update("sources",patch,"tester");
const refresh = async()=>{
  windows=[];
  await sync.prepare("meta");
  for(const w of windows) assert.ok(w.start<=w.end && w.end<=sync.shift(w.start,13));
};
const history = async()=> (await pool.query(`SELECT first_day::text,last_error FROM sync_state
  JOIN ad_accounts USING(source,account) WHERE source='meta' AND report='adDays'`)).rows[0];

test("Lifetime conversion and concept history",async t=>{
  t.after(()=>pool.end());
  await require("../src/migrate").migrate();
  await save({launch_date:ago(120),meta:{conversion_action:"lead"},pauser:{enabled:true}});

  await t.test("A first sync covers launch, including empty days",async()=>{
    await refresh();
    for(const level of ["ad","campaign"]) assert.equal(windows.find(w=>w.level===level).start,ago(120));
    assert.equal((await history()).first_day,ago(120));
    const result=await pauser.preview();
    assert.equal(result.spared.find(s=>s.adId==="1").guardrail,"has_conversions");
    assert.deepEqual(result.decisions.map(d=>[d.adId,d.rule,d.metrics.conceptSpend]),[["2","concept_no_conversions",1030]]);
    await refresh();
    assert.equal(windows[0].start,ago(29));
    assert.equal((await history()).first_day,ago(120));
    await save({meta:{launch_date:ago(60)}});
    await refresh();
    const later=await pauser.preview();
    assert.equal(later.spared.find(s=>s.adId==="1").guardrail,"has_conversions");
    assert.deepEqual(later.decisions,[]);
  });

  await t.test("An incomplete lifetime blocks every pause rule including the cap",async()=>{
    await require("../src/connections").select("meta","act_22");
    await save({launch_date:"",pauser:{enabled:true,activeCap:1}});
    await refresh();
    assert.equal((await history()).first_day,ago(89));
    const result=await pauser.preview();
    for (const id of ["1","4","5"]) {
      const protectedAd=result.spared.find(s=>s.adId===id);
      assert.equal(protectedAd.guardrail,"incomplete_history");
      assert.match(protectedAd.note,/history starts|Creation date missing/);
      assert.ok(!result.decisions.some(d=>d.adId===id));
    }
    assert.match(result.spared.find(s=>s.adId==="5").note,new RegExp(ago(90)));
    await save({pauser:{activeCap:18}});
    const live=await pauser.run();
    assert.equal(live.armed,true);
    assert.equal(live.executed,0);
    assert.equal(writes,0);
  });

  await t.test("Moving launch earlier fills the gap only after all periods succeed",async()=>{
    await save({meta:{launch_date:ago(120)}});
    assert.ok((await pauser.preview()).totals.dataStale);
    failDay=ago(100);
    await assert.rejects(sync.prepare("meta"),/Missing period/);
    assert.deepEqual(await history(),{first_day:ago(89),last_error:"Missing period"});
    assert.equal((await pauser.run()).armed,false);
    failDay=null;
    await refresh();
    const ranges=windows.filter(w=>w.level==="ad");
    assert.equal(ranges[0].start,ago(120));
    assert.equal(ranges[2].end,ago(90));
    assert.equal(ranges[3].start,ago(29));
    assert.equal((await history()).first_day,ago(120));
    const result=await pauser.preview();
    assert.equal(result.spared.find(s=>s.adId==="1").guardrail,"has_conversions");
    assert.equal(result.decisions[0].rule,"concept_no_conversions");
  });

  await t.test("An unknown conversion disarms the engine. Record before pausing and resume with manual writes",async t=>{
    await save({meta:{conversion_action:"misspelled"}});
    const blocked=await pauser.run();
    assert.equal(blocked.armed,false);
    assert.match(blocked.totals.dataStale,/no rows/);
    await save({meta:{conversion_action:"lead"}});
    let seen=false;
    t.mock.method(meta,"post",async(id,body)=>{
      if (body.status==="PAUSED") {
        const {rows}=await pool.query("SELECT * FROM pause_decisions WHERE ad_id=$1 ORDER BY id DESC LIMIT 1",[id]);
        seen=rows[0]?.skipped==="Not completed" && !rows[0].dry_run;
      }
      return {success:true};
    });
    const run=await pauser.run();
    assert.equal(run.executed,1);
    assert.equal(seen,true);
    await save({pauser:{enabled:false},writes_enabled:false});
    const request=require("./request");
    const resume=()=>request("POST","/api/pauser/resume/2",{});
    assert.equal((await resume()).dryRun,true);
    await save({writes_enabled:true});
    assert.equal((await resume()).decisionsStamped,1);
  });

  await t.test("The 37 month limit protects older ads even with a launch date",async()=>{
    assert.equal(sync.metaLimit("2027-03-31"),"2024-02-29");
    assert.equal(sync.metaLimit("2026-03-31"),"2023-02-28");
    ads.push(ad("6","Too old",ago(1500)+"T12:00:00Z"));
    await save({launch_date:ago(1600)});
    await refresh();
    assert.equal(windows[0].start,sync.metaLimit(today));
    assert.equal((await history()).first_day,sync.metaLimit(today));
    assert.equal((await pauser.preview()).spared.find(s=>s.adId==="6").guardrail,"incomplete_history");
  });
});
