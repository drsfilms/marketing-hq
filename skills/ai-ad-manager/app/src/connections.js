"use strict";

const { google, meta } = require("./platforms");
const hubspot = require("./hubspot_source");
const reddit = require("./reddit");
const config = require("./config_store");
const { ownedTransaction, exclusive } = require("./database");

const providers = { google: ()=>google.connected(), meta: ()=>meta.connected(), hubspot: ()=>hubspot.connected(),
  reddit: () => reddit.configured() && require("./token_crypto").keyConfigured() };
async function accounts(source) {
  if (!Object.hasOwn(providers,source) || !providers[source]()) throw new Error("Not connected");
  if (source === "meta") return (await meta.accounts()).map(a => ({ id: meta.account(a.id), name: a.name }));
  if (source === "google") {
    const choices = new Map();
    for (const root of await require("./google").customerTree()) {
      for (const c of root.clients || []) if (!c.manager) choices.set(c.id, { id: String(c.id), name: c.name });
      if (!root.clients?.length) choices.set(root.root, { id: root.root });
    }
    return [...choices.values()];
  }
  if (source === "hubspot") return [];
  return (await reddit.api("GET","/me/ad_accounts")).data.map(a => ({ id: a.id, name: a.name }));
}

async function check(source) {
  const result = { configured: providers[source](), account: config.account(source), accounts: [] };
  result.secrets = Object.fromEntries(({
    google:["GOOGLE_ADS_CREDENTIALS","GOOGLE_ADS_DEVELOPER_TOKEN","GOOGLE_ADS_LOGIN_CUSTOMER_ID"],
    meta:["META_ACCESS_TOKEN"],hubspot:["HUBSPOT_TOKEN"],
    reddit:["REDDIT_CLIENT_ID","REDDIT_CLIENT_SECRET","REDDIT_REDIRECT_URI","TOKEN_KEY"],
  })[source].map(key=>[key,Boolean(process.env[key]?.trim())]));
  if (result.configured) {
    try {
      if (source === "hubspot") {
        result.account = null;
        result.missingFields = await hubspot.missingFields();
      } else result.accounts = await accounts(source);
      result.ok = true;
    }
    catch { result.error = "Check account access and permissions"; }
  }
  return result;
}
async function select(source, account, actor="service") {
  if (!(await accounts(source)).some(a => a.id === account)) throw new Error("Choose an accessible account");
  return exclusive("sync-" + source, async () => {
    if (source === "google") await google.accountInfo(account);
    if (source === "meta") await meta.accountInfo(account);
    await ownedTransaction(async db=>{
      await db.query("SELECT pg_advisory_xact_lock(88013)");
      const previous=(await db.query("SELECT account FROM ad_accounts WHERE source=$1",[source])).rows[0]?.account || config.account(source);
      if (previous && previous!==account) {
        await db.query("UPDATE sync_state SET last_error='Sync required after account change' WHERE source=$1 AND account=$2",[source,account]);
        const switches = {
          meta:[["sources","writes_enabled"],["sources","pauser","enabled"]],
          google:[["sources","writes_enabled"],["client","agent","enabled"],["client","writes","enabled"],["core_automation","apply_enabled"]],
          reddit:[["sources","writes_enabled"]],
        };
        for(const [name,...path] of switches[source]) {
          await db.query(`UPDATE app_config SET value=jsonb_set(value,$2::text[],'false'),updated_at=now(),updated_by=$3 WHERE name=$1`,[name,path,actor]);
        }
      }
      await db.query(`INSERT INTO ad_accounts(source,account) VALUES($1,$2) ON CONFLICT(source)
        DO UPDATE SET account=excluded.account,zone=null,currency=null WHERE ad_accounts.account<>excluded.account`,[source,account]);
    });
    await config.refresh(true);
    return { account };
  });
}
module.exports = { accounts, select, async list() {
  return Object.fromEntries(await Promise.all(Object.keys(providers).map(async s => [s, await check(s)])));
} };
