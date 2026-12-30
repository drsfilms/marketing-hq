"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {tsImport} = require("tsx/esm/api");
const load = file => tsImport("../google-ads/core/google-ads/"+file+".ts",__filename);
const account = "7".repeat(10);
process.env.GOOGLE_ADS_CUSTOMER_ID=account;
process.env.GOOGLE_ADS_CREDENTIALS=JSON.stringify({client_id:"test",client_secret:"test",refresh_token:"test"});
process.env.CLOUDFLARE_ACCOUNT_ID="test";
process.env.CLOUDFLARE_API_TOKEN="test";
process.env.ACTUATOR_LIVE="true";
process.env.DAILY_LIMIT_USD="5";
for(const key of ["DATABASE_URL","GOOGLE_ADS_LOGIN_CUSTOMER_ID","GOOGLE_ADS_DEVELOPER_TOKEN","GOOGLE_ADS_API_VERSION"]) delete process.env[key];
const {pool}=require("../src/database");
const {google,ai}=require("../src/platforms");
const paid=require("../src/paid");
const sync=require("../src/sync");
const config=require("../src/config_store");
const client=require("@app/client");
client.timing.second=0;
const requests=[];
let idea, lost=0;
const models=[];
global.fetch=async(url,init)=>{
  const {host,pathname}=new URL(url);
  if(host==="oauth2.googleapis.com") return Response.json({access_token:"test",expires_in:3600});
  if(host==="googleads.googleapis.com" && pathname.endsWith(":generateKeywordIdeas")){
    idea=JSON.parse(init.body);
    return Response.json({results:[{text:"two words",keywordIdeaMetrics:{
      avgMonthlySearches:"42",competition:"LOW",lowTopOfPageBidMicros:"250000",highTopOfPageBidMicros:"2000000"}}]});
  }
  if(host==="api.cloudflare.com" && pathname.endsWith("/chat/completions")){
    models.push(JSON.parse(init.body).model);
    if(lost-- > 0) throw new Error("Connection closed");
    return Response.json({choices:[{message:{content:"Reply"}}]});
  }
  requests.push(host); throw new Error("Unexpected host");
};
const one=async(sql,args)=>(await pool.query(sql,args)).rows[0];
const zone="America/Los_Angeles";
const day=sync.today(zone);
const budgetNames=["4","5"].map(k=>"customers/"+account+"/campaignBudgets/"+k);
const amounts=[100,100];
let operations=[],providerDown=false;
const empty=async()=>[];
const terms=[
  {adGroupId:"61",cost:10,conversions:1},{adGroupId:"62",cost:500,conversions:0}
].map(r=>({...r,searchTerm:"search term",date:day,campaignId:"4",clicks:3}));
Object.assign(google,{
  accountInfo:async()=>({timeZone:zone}),
  campaigns:async()=>[{id:"4",name:"Testing"},{id:"5",name:"Winners"}],
  adGroups:async()=>[{id:"61",campaignId:"4",status:"ENABLED"}],
  keywords:async()=>[{adGroupId:"61",campaignId:"4",criterionId:"8",text:"enabled target",status:"ENABLED",negative:false}],
  campaignNegatives:async()=>["1","2","3"].map(n=>({criterionId:n,campaignId:"4",text:"negative "+n,matchType:"EXACT"})),
  sharedNegatives:empty,budgets:empty,conversionActions:empty,ads:empty,
  campaignDays:empty,adGroupDays:empty,adDays:empty,landingPageDays:empty,conversionDays:empty,impressionShareDays:empty,
  searchTermDays:async(id,range)=>terms.filter(t=>t.date>=range.start && t.date<=range.end),
  search:async(id,query)=>{
    if (!query.includes("campaign_budget.amount_micros")) return [];
    if (providerDown) throw new Error("Read failed");
    return amounts.map((amount,i)=>({campaign:{id:String(4+i)},campaignBudget:{resourceName:budgetNames[i],amountMicros:amount*1e6}}));
  },
  mutateResource:async(id,resource,ops,{validateOnly})=>{
    if(validateOnly) throw Object.assign(new Error("Lost validation"),{sent:null});
    operations.push(ops);
    return {mutateOperationResponses:ops.map(op=>{
      const change=op.campaignBudgetOperation?.update;
      if(change) amounts[budgetNames.indexOf(change.resourceName)] = change.amountMicros/1e6;
      return {result:{resourceName:change?.resourceName || op.campaignCriterionOperation?.remove || "result"}};
    })};
  },
});
test("Container vars and Postgres pool",async()=>{
  const spec=require("../app.json");
  assert.deepEqual(spec.env.filter(name=>name in spec.vars),[]);
  assert.equal(spec.vars.ACTUATOR_LIVE,"false");
  assert.equal(spec.vars.PAUSER_LIVE,"false");
  const path=require.resolve("../src/database"),old=require.cache[path];
  delete require.cache[path];
  process.env.DATABASE_URL="postgres://invalid.invalid/test";
  try {
    const fresh=require(path).pool;
    assert.ok(fresh.listenerCount("error")>0);
    await fresh.end();
  } finally {delete process.env.DATABASE_URL;require.cache[path]=old;}
});

test("Google account safeguards",async t=>{
  t.after(async()=>{await pool.end();assert.deepEqual(requests,[]);});
  await require("../src/server").boot();
  await config.update("client",{display_name:"Test",product_one_liner:"Test",relevance:{product_context:"Test"},
    campaigns:{testing_campaign_id:"4",winners_campaign_id:"5"},
    promotion:{landing_page_url:"https://example.org",headline_pool:["One","Two"],descriptions:["One","Two"]},
    budget:{max_total_daily_budget:250,max_daily_shift_pct:0.1},writes:{enabled:true}},"tester");
  await sync.prepare("google");
  const cfg=(await load("config")).loadClientConfig();
  const {createRunContext}=await load("context");
  const {createAdsTools}=await load("tools");
  const {approveChange,undoChange,rejectChange}=await load("changes");
  const {getScoreboard}=await load("scoreboard");
  const tools=async n=>createAdsTools(await createRunContext(cfg,"run"+n));
  const action=async tool=>one("SELECT * FROM google_ads_actions WHERE tool=$1 ORDER BY created_at DESC LIMIT 1",[tool]);
  const budget=(n,testingDaily,winnersDaily)=>tools(n).then(x=>x.rebalance_budgets.execute({testingDaily,winnersDaily,reason:"test"}));

  await t.test("The agent cannot clear a person's blocked terms",async()=>{
    const editor=(await tools("memory")).memory_set;
    await assert.rejects(editor.execute({key:"blocked_terms",value:"[]"}),/person/);
  });

  await t.test("Winners pauses require spend, poor CPA and an enabled group at both reads",async()=>{
    const {pauseAdGroup}=await load("writes");
    const client=structuredClone(cfg);
    client.winners_guardrails={...cfg.winners_guardrails,target_cpa:200,demote_min_spend:200,demote_cpa_multiple:2};
    let status="ENABLED",live="ENABLED",cost=300,conversions=12,sends=0;
    const rows=s=>["71","72"].map(id=>({adGroup:{id,status:id==="71"?s:"ENABLED"},adGroupAd:{status:"ENABLED",ad:{id}}}));
    const ads={
      report:async report=>report==="ads"?rows(status):report==="adDays"?
        [{adGroupAd:{ad:{id:"71"}},metrics:{costMicros:cost*1e6,conversions}}]:[],
      search:async()=>rows(live),
      mutate:async()=>{sends++;return {};},
    };
    const pause=()=>pauseAdGroup(ads,client,{adGroupId:"71",campaign:"winners",dryRun:false});
    assert.equal((await pause()).applied,false);
    cost=100;conversions=0;
    assert.equal((await pause()).applied,false);
    cost=600;conversions=1;status="PAUSED";
    assert.equal((await pause()).applied,false);
    status="ENABLED";live="PAUSED";
    assert.equal((await pause()).applied,false);
    assert.equal(sends,0);
    live="ENABLED";
    const result=await pause();
    assert.equal(result.detail.previousStatus,"ENABLED");
    assert.equal(sends,1);
  });

  await t.test("Shared and reused budgets stop both the agent and bootstrap",async t=>{
    const {liveBudgets}=await load("writes");
    const get=config.get;
    t.mock.method(config,"get",name=>name==="testers_build"?{campaigns:{testing:{daily_budget:50},winners:{daily_budget:50}},ad_groups:[]}:get(name));
    const api=require("../src/google");
    let rows;
    t.mock.method(api,"search",async query=>query.includes("campaign_budget.reference_count")?rows:[]);
    t.mock.method(api,"post",async()=>assert.fail("Unexpected write"));
    for (const fields of [{explicitlyShared:true},{referenceCount:"2"},{}]) {
      rows=["4","5"].map(id=>{
        const resourceName=Object.keys(fields).length?id:"1";
        return {campaign:{id,campaignBudget:resourceName,status:"PAUSED"},campaignBudget:{resourceName,...fields}};
      });
      await assert.rejects(liveBudgets({search:api.search},["4","5"]),/Shared/);
      assert.match((await require("../src/gads_bootstrap").run("apply")).refused,/own budget/);
    }
  });

  await t.test("HTML edits omit photo bytes and retry ambiguous edits with guidance",async t=>{
    const editor=require("../src/editor");
    const photo="data:image/png;base64,"+"A".repeat(350000);
    let attempts=0;
    t.mock.method(ai,"llm",async({messages})=>{
      assert.ok(!JSON.stringify(messages).includes("data:image/png"));
      if(attempts++) assert.match(messages.at(-1).content,/exactly one match/);
      const edits=[attempts===1?{find:"old",replace:"new"}:{find:"<b>old",replace:"<b>new"}];
      return {choices:[{message:{content:JSON.stringify({edits})}}]};
    });
    const html='<img src="'+photo+'"><b>old</b>old';
    const out=await editor.aiEdit({html,instruction:"Change bold text"});
    assert.equal(attempts,2);
    assert.ok(out.html===html.replace("<b>old","<b>new"));
  });

  await t.test("Keyword Planner receives numeric IDs and returns volume and bids",async()=>{
    const r=await require("../src/research").lookup("keywords_for_site/live",{target:"example.org",limit:7});
    assert.deepEqual(idea.urlSeed,{url:"https://example.org"});
    assert.equal(idea.language,"languageConstants/1000");
    assert.deepEqual(idea.geoTargetConstants,["geoTargetConstants/2840"]);
    assert.equal(idea.pageSize,7);
    const row=r.tasks[0].result[0];
    assert.deepEqual([row.keyword,row.search_volume,row.competition,row.lowBid,row.highBid],["two words",42,"LOW",0.25,2]);
  });

  await t.test("Unanswered calls are booked once, missing usage gets an estimate",async()=>{
    const body={model:ai.FAST[0],messages:[{role:"user",content:"Text"}],max_tokens:4000};
    lost=1;
    await paid.withRun("gateway",1,async b=>{
      await assert.rejects(paid.chat({...body,model:"unknown"}),/price/);
      const a=await paid.chat(body);
      assert.ok(a.estimated);
      const missed=ai.priceOf(body.model,{prompt_tokens:JSON.stringify(body).length/3,completion_tokens:4000});
      assert.ok(b.usd>missed && b.usd<2*missed);
      assert.equal(a.usd,b.usd);
    });
  });

  await t.test("Each backup must fit three attempts after lost answers",async()=>{
    const body = {model:ai.FAST.slice(0,2),messages:[{role:"user",content:"Test"}],max_tokens:4000};
    const first = {...body,model:body.model[0]};
    const cost = ai.priceOf(first.model,{prompt_tokens:JSON.stringify(first).length/3,completion_tokens:4000});
    models.length=0;
    lost=3;
    await paid.withRun("lost",4*cost,async b=>{
      await assert.rejects(paid.chat(body),/spending limit/);
      assert.deepEqual(models,Array(3).fill(first.model));
      assert.ok(Math.abs(b.usd-3*cost)<1e-9);
      assert.equal(b.held,0);
    });
    lost=3;
    await paid.withRun("backup",7*cost,async b=>{
      const answer = await paid.chat(body);
      assert.equal(answer.model,body.model[1]);
      assert.equal(answer.usd,b.usd);
      assert.ok(b.usd>3*cost && b.usd<4*cost);
      assert.equal(models.length,7);
    });
  });

  await t.test("No impressions is fresh until the last complete account day falls behind",async()=>{
    const board=await getScoreboard(cfg,[7],"campaign");
    assert.deepEqual(board.rows,[]);
    assert.ok(board.reportsLagHours<1 && board.reportsLagHours!=null);
    assert.equal((await sync.freshness("google")).stale,false);
    await pool.query("UPDATE sync_state SET complete_day=complete_day-4 WHERE report='campaignDays'");
    assert.equal((await sync.freshness("google")).stale,true);
    assert.ok((await getScoreboard(cfg,[7],"campaign")).reportsLagHours>12);
    await sync.prepare("google");
  });

  await t.test("An ended campaign with old impressions does not set the account age",async()=>{
    await pool.query(`INSERT INTO report_rows(source,account,report,day,key,data)
      VALUES('google',$1,'campaignDays',$2,'ended','{"campaignId":"99","impressions":5}'),
            ('google',$1,'campaignDays',$3,'current','{"campaignId":"4","impressions":20}')`,
      [account,sync.shift(day,-60),day]);
    assert.equal((await sync.freshness("google")).stale,false);
    assert.ok((await getScoreboard(cfg,[90],"campaign")).reportsLagHours<1);
    await pool.query("DELETE FROM report_rows WHERE key IN ('ended','current')");
  });

  await t.test("Testing spend includes the ad group with no conversions",async()=>{
    const {listSearchTerms}=await load("search-terms");
    const [r]=await listSearchTerms(cfg,{campaign:"testing",promotionTerm:"Search term",lookbackDays:30,sort:"conversions",conversions:"converters"});
    assert.equal(r.cpa,510);
    assert.equal(r.adGroupId,"61");
    const x=await tools(0);
    assert.equal((await x.promote_search_term.execute({term:"Search term",reason:"test"})).blocked,"below_threshold");
    assert.equal((await x.add_negative.execute({campaign:"testing",term:"target",matchType:"PHRASE",scope:"campaign",reason:"test"})).blocked,"blocks_target_keyword");
    assert.equal((await x.add_negative.execute({campaign:"testing",term:"search term",matchType:"EXACT",scope:"campaign",reason:"test"})).blocked,"insufficient_evidence");
    await assert.rejects(require("../src/gcore").applyNegative(require("../src/google"),{campaign_id:"4",term:"enabled target",match_type:"EXACT"}),/blocks an enabled/);
    assert.equal(operations.length,0);
  });

  await t.test("Search words keep accents, vowel marks and numbers across sync and migration",async()=>{
    const term = "CAFÉ हिंदी ２";
    const raw = "CAFE\u0301—हिंदी   ２";
    const wordKey = require("../src/words");
    assert.equal(wordKey(raw),"café हिंदी ２");
    assert.notEqual(wordKey(raw),wordKey("cafe हद ２"));
    terms.push({...terms[0],searchTerm:raw},{...terms[1],searchTerm:term});
    await sync.prepare("google");
    const {listSearchTerms}=await load("search-terms");
    const get=()=>listSearchTerms(cfg,{campaign:"testing",promotionTerm:term,lookbackDays:30,sort:"spend"});
    assert.equal((await get())[0].cpa,510);
    await pool.query("UPDATE report_rows SET data=data-'searchWords' WHERE report='searchTermDays'");
    await require("../src/migrate").migrate();
    assert.equal((await get())[0].cpa,510);
    assert.equal((await one("SELECT search_words FROM google.search_term_stats WHERE search_term=$1",[raw])).search_words,wordKey(term));
    const result=await (await tools("words")).add_negative.execute({campaign:"testing",scope:"campaign",term:"café हिंदी",matchType:"PHRASE",reason:"test"});
    assert.equal(result.blocked,"insufficient_evidence");
    assert.equal((await load("writes")).covers("café हिंदी","PHRASE",raw),true);
  });

  await t.test("Lost validation never becomes an unknown write",async()=>{
    await assert.rejects(require("../src/google").post("googleAds:mutate",{mutateOperations:[],validateOnly:true}),e=>e.sent===false && e.validateOnly);
    assert.equal(await one("SELECT * FROM ad_actions"),undefined);
  });

  await t.test("Google clone sends the approved pins and URL to the destination group",async t=>{
    const request=require("./request");
    await config.update("sources",{writes_enabled:true},"test");
    const ad={id:"91",type:"RESPONSIVE_SEARCH_AD",finalUrls:["https://example.org/seen"],
      responsiveSearchAd:{headlines:[{text:"First",pinnedField:"HEADLINE_1"},{text:"Second"},{text:"Third"}],
        descriptions:[{text:"Body"},{text:"More"}]}};
    t.mock.method(google,"search",async(id,q)=>q.includes("FROM ad_group_ad")?[{adGroupAd:{ad}}]:[]);
    const calls=[];
    t.mock.method(google,"mutateResource",async(id,resource,ops)=>{
      calls.push(ops[0]);
      return {results:[{resourceName:"customers/"+id+"/adGroupAds/62~92"}]};
    });
    const {launch:l}=await request("POST","/api/launch",{channel:"google",type:"clone_ad",sourceAdGroupId:"61",
      sourceAdId:"91",destinationAdGroupId:"62"},{},201);
    ad.finalUrls[0]="https://example.org/changed";
    const url="/api/launch/"+l.id;
    await request("POST",url+"/approve",{hash:l.hash});
    assert.deepEqual(calls[0].create.ad.responsiveSearchAd.headlines[0],{text:"First",pinnedField:"HEADLINE_1"});
    assert.deepEqual(calls[0].create.ad.finalUrls,["https://example.org/seen"]);
    await request("POST",url+"/resume",{});
    assert.match(calls[1].update.resourceName,/62~92$/);
    await config.update("sources",{writes_enabled:false},"test");
  });

  await t.test("Approval waits through read failure, stale data, cap and lock",async()=>{
    assert.equal((await budget(1,100,105)).pendingApproval,true);
    const {id}=await action("rebalance_budgets");
    const waiting=async()=>assert.deepEqual(await one("SELECT review_status,resolved_at FROM google_ads_actions WHERE id=$1",[id]),{review_status:"pending",resolved_at:null});
    await pool.query(`INSERT INTO report_rows(source,account,report,day,key,data)
      VALUES('google',$1,'campaignDays',$2,'drop','{"campaignId":"4","impressions":1400}')`,[account,sync.shift(day,-5)]);
    assert.match((await approveChange(id)).error,/Serving health/);
    await waiting();
    await pool.query("DELETE FROM report_rows WHERE key='drop'");
    providerDown=true;
    await assert.rejects(approveChange(id),/Read failed/);
    providerDown=false;
    await waiting();
    await pool.query("UPDATE sync_state SET last_error='Interrupted' WHERE report='ads'");
    await assert.rejects(approveChange(id),/stale/);
    await waiting();
    await sync.prepare("google");
    await config.update("client",{budget:{max_total_daily_budget:200}},"tester");
    assert.equal((await approveChange(id)).ok,false);
    await waiting();
    await config.update("client",{budget:{max_total_daily_budget:250}},"tester");
    process.env.ACTUATOR_LIVE="false";
    await assert.rejects(approveChange(id),/Lost validation/);
    await waiting();
    process.env.ACTUATOR_LIVE="true";
    assert.equal((await rejectChange(id)).ok,true);
    assert.equal((await budget(2,100,105)).blocked,"recent_decision");
    assert.equal((await budget(2,100,103)).blocked,"recent_decision");
    assert.equal(operations.length,0);
  });

  await t.test("A core negative that goes back to pending has no approver",async()=>{
    const db=require("../src/gcore_db");
    const run=await db.startRun({trigger:"test",batchKey:"test"});
    await db.insertProposals(run.id,[{campaignId:"4",term:"test",matchType:"EXACT",klass:"review",reason:"test"}]);
    const [row]=await db.negativesForRun(run.id);
    const [claim]=await db.claimPending([row.id]);
    const pending=await db.setNegative(claim.id,{status:"pending",error:"read failed",by:"tester"});
    assert.equal(pending.decided_by,null);
    assert.equal(pending.decided_at,null);
    assert.equal(pending.error,"read failed");
    assert.equal((await db.setNegative(row.id,{status:"applied",by:"tester"})).decided_by,"tester");
    await db.setNegative(row.id,{status:"undone",by:"tester"});
    assert.ok((await db.priorNegativeKeys()).has("4|test"));
    await pool.query("UPDATE gcore_negatives SET decided_at=now()-interval '31 days' WHERE id=$1",[row.id]);
    const prior=await db.priorNegativeKeys();
    assert.equal(prior.has("4|test"),false);
    assert.ok(prior.has("4|test|EXACT"));
  });

  await t.test("A confirmed lost budget change counts against both opening and live amounts",async t=>{
    const mutate=google.mutateResource;
    t.mock.method(google,"mutateResource",async(...args)=>{
      await mutate(...args);
      throw Object.assign(new Error("No answer"),{sent:null});
    },{times:1});
    assert.match((await budget("lost",95,100)).error,/Unknown result/);
    const row = await one("SELECT id,budget_before FROM ad_actions WHERE status='unknown'");
    assert.deepEqual(row.budget_before,{testingDaily:100,winnersDaily:100});
    await require("./request")("POST","/api/actions/"+row.id+"/review",{status:"applied"});
    assert.equal((await budget("opening",89,100)).blocked,"budget_step");
    amounts[0]=85; // Changed outside this app.
    assert.equal((await budget("live",96,100)).blocked,"budget_step");
    assert.equal(amounts[0],85);
    amounts[0]=100;
    await pool.query("UPDATE ad_actions SET created_at=now()-interval '2 days' WHERE id=$1",[row.id]);
    assert.equal(await (await load("policy")).dayStart(cfg),undefined);
  });

  await t.test("Daily step across runs and undo from the original amount",async()=>{
    assert.equal((await budget(3,90,100)).applied,true);
    const {id}=await action("rebalance_budgets");
    assert.equal((await budget(4,81,100)).blocked,"budget_step");
    assert.equal((await undoChange(id)).ok,true);
    assert.deepEqual(amounts,[100,100]);
    assert.equal((await budget(5,90,100)).blocked,"recent_decision");
    assert.equal((await budget(5,97,100)).blocked,"recent_decision");
    assert.equal((await budget(5,103,100)).pendingApproval,true);
    await pool.query("UPDATE google_ads_actions SET undone_at=now()-interval '31 days',created_at=now()-interval '31 days' WHERE id=$1",[id]);
    assert.equal((await budget(6,90,100)).applied,true);
    await pool.query(`UPDATE google_ads_actions SET created_at=
      (date_trunc('day',now() AT TIME ZONE $1)-interval '1 minute') AT TIME ZONE $1
      WHERE tool='rebalance_budgets'`,[zone]);
    await pool.query(`UPDATE ad_actions SET created_at=
      (date_trunc('day',now() AT TIME ZONE $1)-interval '1 minute') AT TIME ZONE $1
      WHERE budget_before IS NOT NULL`,[zone]);
    assert.equal((await budget(7,81,100)).applied,true);
  });

  await t.test("An exact undo of the second change ignores a tighter step and serving health",async()=>{
    assert.equal((await budget("second",85,100)).pendingApproval,true);
    const {id}=await action("rebalance_budgets");
    assert.equal((await approveChange(id)).ok,true);
    assert.deepEqual(amounts,[85,100]);
    await config.update("client",{budget:{max_daily_shift_pct:0.01}},"tester");
    await pool.query(`INSERT INTO report_rows(source,account,report,day,key,data)
      VALUES('google',$1,'campaignDays',$2,'drop','{"campaignId":"4","impressions":1400}')`,[account,sync.shift(day,-5)]);
    amounts[0]=86;
    assert.equal((await undoChange(id)).ok,false);
    amounts[0]=85;
    assert.equal((await undoChange(id)).ok,true);
    assert.deepEqual(amounts,[81,100]);
    await pool.query("DELETE FROM report_rows WHERE key='drop'");
    await config.update("client",{budget:{max_daily_shift_pct:0.1}},"tester");
  });

  await t.test("An undone negative stays blocked across match types",async()=>{
    const old={campaign:"testing",scope:"campaign",term:"Free trial",matchType:"EXACT"};
    await pool.query(`INSERT INTO google_ads_actions(client_key,customer_id,run_id,tool,input,result,dry_run,undone_at)
      VALUES('default',$1,'test','add_negative',$2,'{"applied":true}',false,now())`,[account,old]);
    const result=await (await tools("again")).add_negative.execute({...old,term:"free trial",matchType:"PHRASE",reason:"test"});
    assert.equal(result.blocked,"recent_decision");
  });

  await t.test("A person approves external negative removals. App-created ones can be undone directly",async()=>{
    const resource=n=>"customers/"+account+"/campaignCriteria/4~"+n;
    const remove=async n=>(await tools(8)).remove_negative.execute({campaign:"testing",resourceName:resource(n),reason:"test"});
    assert.equal((await remove(1)).pendingApproval,true);
    const first=await action("remove_negative");
    assert.equal((await rejectChange(first.id)).ok,true);
    assert.equal((await remove(1)).blocked,"recent_decision");
    assert.equal((await remove(2)).pendingApproval,true);
    const pending=await action("remove_negative");
    await pool.query(`INSERT INTO report_rows(source,account,report,day,key,data)
      VALUES('google',$1,'campaignDays',$2,'drop','{"campaignId":"4","impressions":1400}')`,[account,sync.shift(day,-5)]);
    assert.match((await approveChange(pending.id)).error,/Serving health/);
    assert.equal((await action("remove_negative")).review_status,"pending");
    await pool.query("DELETE FROM report_rows WHERE key='drop'");
    assert.equal((await approveChange(pending.id)).ok,true);
    await pool.query(`INSERT INTO google_ads_actions(client_key,customer_id,run_id,tool,input,result,dry_run)
      VALUES('default',$1,'test','add_negative','{}',$2,false)`,[account,JSON.stringify({applied:true,resourceNames:[resource(3)]})]);
    assert.equal((await remove(3)).applied,true);
  });

  await t.test("Resume bypasses serving health but still needs fresh reports",async()=>{
    const {id}=await one(`INSERT INTO google_ads_actions(client_key,customer_id,run_id,tool,input,result,dry_run)
      VALUES('default',$1,'test','pause_ad_group','{"adGroupId":"61"}','{"applied":true,"detail":{"previousStatus":"ENABLED"}}',false) RETURNING id`,[account]);
    await pool.query("UPDATE sync_state SET last_error='Read failed' WHERE report='campaignDays'");
    await assert.rejects(undoChange(id),/stale/);
    await sync.prepare("google");
    await pool.query(`INSERT INTO report_rows(source,account,report,day,key,data)
      VALUES('google',$1,'campaignDays',$2,'past','{"campaignId":"4","impressions":1400}')`,[account,sync.shift(day,-5)]);
    const health=await (await load("health")).getServingHealth(cfg);
    assert.equal(health.testing.healthy,false);
    assert.equal((await undoChange(id)).ok,true);
    assert.equal(operations.at(-1)[0].adGroupOperation.update.status,"ENABLED");
    const negative=await action("remove_negative");
    assert.equal((await undoChange(negative.id)).ok,true);
    assert.equal(operations.at(-1)[0].campaignCriterionOperation.create.keyword.text,"negative 3");
  });

  await t.test("An active request keeps its lock during recovery",async()=>{
    const actions=require("../src/actions");
    await actions.send("google",account,"agent","googleAds:mutate",[],async()=>{
      await actions.recover();
      assert.equal((await one("SELECT status FROM ad_actions ORDER BY id DESC LIMIT 1")).status,"sending");
      return {ok:true};
    });
    assert.equal((await one("SELECT status FROM ad_actions ORDER BY id DESC LIMIT 1")).status,"applied");
  });

  await t.test("Interrupted sends require review",async()=>{
    await pool.query("INSERT INTO ad_actions(source,account,scope,path) VALUES('google',$1,'agent','googleAds:mutate')",[account]);
    await require("../src/actions").recover();
    assert.equal((await one("SELECT status FROM ad_actions ORDER BY id DESC LIMIT 1")).status,"unknown");
    await assert.rejects(require("../src/google").post("googleAds:mutate",{mutateOperations:[],validateOnly:false}),/unknown/);
  });
});
