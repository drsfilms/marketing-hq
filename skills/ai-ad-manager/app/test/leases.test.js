"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

delete process.env.DATABASE_URL;
process.env.META_AD_ACCOUNT_ID = "11";
process.env.ACTUATOR_LIVE = "true";
process.env.PAUSER_LIVE = "true";
global.fetch = async () => { throw Error("Unexpected network request"); };

const {pool,exclusive,busy,assertLeases} = require("../src/database");
const {meta} = require("../src/platforms");
const sync = require("../src/sync");
const empty = async () => [];
const posts = [];
Object.assign(meta,{
  all:async()=>[],
  connected:()=>true, accountInfo:async()=>({timezone_name:"America/New_York"}),
  campaigns:empty, adSets:empty, ads:empty, insights:async(id,r)=>r.level==="campaign"?[{campaign_id:"9",date:r.start,actions:{lead:1}}]:[],
  post:async path=>{ posts.push(path); return {success:true}; },
});
const pause = id => require("../src/meta").setAdStatus(id,"PAUSED","pause");
const expire = name => pool.query("UPDATE job_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE name=$1",[name]);
const blocked = name => e => e.code==="LEASE_LOST" && e.sent===false && e.message.includes(name);
const status = async path => (await pool.query("SELECT status FROM ad_actions WHERE path=$1",[path])).rows[0].status;

test("Job and account leases",async t=>{
  t.after(()=>pool.end());
  await require("../src/migrate").migrate();
  await require("../src/config_store").update("sources",{meta:{conversion_action:"lead"},pauser:{enabled:true}},"tester");
  await sync.prepare("meta");

  await t.test("Two workers need no shared session and only one can run",async t=>{
    t.mock.method(pool,"connect",()=>assert.fail("Tried to keep a session"));
    const started = Promise.withResolvers(), finished = Promise.withResolvers();
    const job = exclusive("pause",async()=>{
      started.resolve();
      await finished.promise;
      await assertLeases();
    });
    await started.promise;
    try {
      assert.equal(await busy(),true);
      await assert.rejects(exclusive("pause",()=>assert.fail("Second worker ran")),/already running/);
    } finally {
      finished.resolve();
      await job;
    }
    assert.equal(await busy(),false);
  });

  await t.test("An expired lease can be reclaimed and the heartbeat extends it",async t=>{
    await pool.query("INSERT INTO job_leases VALUES('pause',$1,now()-interval '1 second')",[randomUUID()]);
    assert.equal(await busy(),false);
    t.mock.timers.enable({apis:["setInterval"]});
    await exclusive("pause",async()=>{
      await pool.query("UPDATE job_leases SET expires_at=now()+interval '5 seconds' WHERE name='pause'");
      t.mock.timers.tick(30001);
      const {rows} = await pool.query("SELECT expires_at>clock_timestamp()+interval '1 minute' AS fresh FROM job_leases");
      assert.equal(rows[0].fresh,true);
    });
  });

  await t.test("A job replaced during preflight cannot write or release its successor",async()=>{
    const next = randomUUID();
    await exclusive("pause",async()=>{
      meta.get = async()=>({account_id:"11"});
      await pause("1");
      meta.get = async()=>{
        await pool.query("UPDATE job_leases SET owner=$1 WHERE name='pause'",[next]);
        return {account_id:"11"};
      };
      await assert.rejects(pause("2"),blocked("pause"));
      await assert.rejects(pause("3"),blocked("pause"));
    });
    assert.deepEqual(posts,["1"]);
    assert.equal(await status("1"),"applied");
    assert.equal(await status("2"),"failed");
    assert.equal((await pool.query("SELECT owner FROM job_leases WHERE name='pause'")).rows[0].owner,next);
    await expire("pause");
  });

  await t.test("The account lease must also be current immediately before a send",async()=>{
    meta.get = async()=>{
      await expire("send-meta-act_11");
      return {account_id:"11"};
    };
    await exclusive("pause",()=>assert.rejects(pause("4"),blocked("send-meta-act_11")));
    assert.equal(await status("4"),"failed");
    assert.deepEqual(posts,["1"]);
  });

  await t.test("A late report cannot replace another worker's sync",async t=>{
    t.mock.method(meta,"campaigns",async()=>{
      await expire("sync-meta");
      return [{id:"12",name:"Late response"}];
    },{times:1});
    await assert.rejects(sync.prepare("meta"),/Lost database lease for sync-meta/);
    assert.deepEqual(await sync.objects("meta","campaigns"),[]);
    await sync.prepare("meta");
  });

  await t.test("Losing the database stops the job even after reconnecting",async t=>{
    const query = pool.query;
    let offline = false;
    t.mock.method(pool,"query",(sql,params)=>{
      if (offline && sql.includes("UPDATE job_leases")) throw Error("Disconnected");
      return query(sql,params);
    });
    meta.get = async()=>{ offline=true; return {account_id:"11"}; };
    await exclusive("pause",async()=>{
      await assert.rejects(pause("5"),blocked("pause"));
      offline=false;
      await assert.rejects(assertLeases(),blocked("pause"));
    });
    assert.equal(await status("5"),"failed");
    assert.deepEqual(posts,["1"]);
  });
});
