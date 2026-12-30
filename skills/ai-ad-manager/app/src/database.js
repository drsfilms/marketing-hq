"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const { randomUUID } = require("node:crypto");
const local = !process.env.DATABASE_URL;
const pool = local ? embedded() : new (require("pg").Pool)({ connectionString: process.env.DATABASE_URL });

if (!local) pool.on("error", () => console.error("Idle Postgres connection closed"));

function embedded() {
  let db;
  const localDb = () => db ??= new (require("@electric-sql/pglite").PGlite)();
  const query = async (sql, params = []) => {
    const r = await localDb().query(sql, params);
    return { ...r, rowCount: r.affectedRows || r.rows.length };
  };
  return { query, transaction: fn => localDb().transaction(fn), end: () => db?.close(),
    connect: async () => ({ query, release() {} }) };
}

async function transaction(fn) {
  if (local) return pool.transaction(fn);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally { db.release(); }
}

// Jobs can cross pooled connections. A nested send must still own its parent job.
const context = new AsyncLocalStorage();
const lifetime = "2 minutes";

function lost(name) {
  return Object.assign(new Error("Lost database lease for " + name + ". Write blocked."), {
    code:"LEASE_LOST", sent:false,
  });
}

async function renew(leases,db=pool) {
  const invalid = leases.find(l=>l.lost);
  if (invalid) throw lost(invalid.name);
  let rows;
  try {
    ({rows} = await db.query(`UPDATE job_leases l SET expires_at=clock_timestamp()+$1::interval
      FROM jsonb_to_recordset($2::jsonb) AS held(name text,owner uuid)
      WHERE l.name=held.name AND l.owner=held.owner AND l.expires_at>clock_timestamp()
      RETURNING l.name`,[lifetime,JSON.stringify(leases)]));
  } catch {
    for (const l of leases) l.lost=true;
    throw lost(leases[0].name);
  }
  for (const l of leases) {
    if (!rows.some(r=>r.name===l.name)) l.lost=true;
    if (l.lost) throw lost(l.name);
  }
}

async function assertLeases(db=pool) {
  const held = context.getStore();
  if (!held?.length) throw lost("this operation");
  await renew(held,db);
}

// Hold the lease rows through commit so a late result cannot overwrite a newer one.
async function ownedTransaction(fn) {
  return transaction(async db => {
    await assertLeases(db);
    return fn(db);
  });
}

async function exclusive(name,fn) {
  const parents = context.getStore() || [];
  if (parents.length) await renew(parents);
  const lease = {name,owner:randomUUID()};
  const {rows} = await pool.query(`INSERT INTO job_leases(name,owner,expires_at)
    VALUES($1,$2,clock_timestamp()+$3::interval)
    ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at
    WHERE job_leases.expires_at<=clock_timestamp() RETURNING name`,[name,lease.owner,lifetime]);
  if (!rows.length) throw new Error(name+" already running");
  const timer = setInterval(()=>{
    renew([lease]).catch(()=>{ lease.lost=true; clearInterval(timer); });
  },30000);
  timer.unref();
  try {
    return await context.run([...parents,lease],fn);
  } finally {
    clearInterval(timer);
    lease.lost=true;
    // A cleanup failure must not change the outcome of a completed send.
    try { await pool.query("DELETE FROM job_leases WHERE name=$1 AND owner=$2",[name,lease.owner]); }
    catch { console.error("Could not release job lease. Waiting for expiry."); }
  }
}

async function busy() {
  const {rows} = await pool.query("SELECT EXISTS(SELECT FROM job_leases WHERE expires_at>clock_timestamp()) AS busy");
  return rows[0].busy;
}
module.exports = { pool, transaction, ownedTransaction, exclusive, assertLeases, busy };
