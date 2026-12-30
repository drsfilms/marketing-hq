"use strict";

// OAuth state is single use. Keep the encrypted sign-in outside the media prefixes.
const files = require("@app/client/files");
const key = "private/reddit.json";
const saved = async () => JSON.parse((await files.get(key))?.toString() || "null");

const crypto = require("crypto");
const { pool } = require("./db");
const tokens = require("./token_crypto");

const AUTHORIZE_URL = "https://www.reddit.com/api/v1/authorize";
const TOKEN_URL = "https://www.reddit.com/api/v1/access_token";
const API = "https://ads-api.reddit.com/api/v3";
// Must match the app's registered Redirect URI byte-for-byte.
const REDIRECT_URI = (process.env.REDDIT_REDIRECT_URI || "").trim() || null;
const SCOPES = ["adsread", "adsedit", "adsconversions", "history", "read"];
const STATE_TTL_MIN = 15;
// Reddit throttles generic user agents hard; it asks for a unique, descriptive one.
const USER_AGENT = "web:ai-ad-manager:v0.1";

function adAccountId() {
  return (require("./config_store").account("reddit") || "").trim() || null;
}

function configured() {
  return Boolean(process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET && REDIRECT_URI);
}
const NOT_CONFIGURED = "REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET / REDDIT_REDIRECT_URI not set";

function basicAuth() {
  return "Basic " + Buffer.from(`${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`).toString("base64");
}

async function startAuthorization() {
  if (!tokens.keyConfigured()) throw new Error(tokens.NO_KEY);
  const state = crypto.randomBytes(24).toString("hex");
  await pool.query(`DELETE FROM reddit_oauth_states WHERE created_at < now() - interval '1 day'`);
  await pool.query(`INSERT INTO reddit_oauth_states (state) VALUES ($1)`, [state]);
  const q = new URLSearchParams({
    client_id: process.env.REDDIT_CLIENT_ID,
    response_type: "code",
    state,
    redirect_uri: REDIRECT_URI,
    duration: "permanent",
    scope: SCOPES.join(","),
  });
  return `${AUTHORIZE_URL}?${q}`;
}

// Single-use: the DELETE both checks and consumes the state.
async function consumeState(state) {
  if (!state) return false;
  const { rowCount } = await pool.query(
    `DELETE FROM reddit_oauth_states
      WHERE state = $1 AND created_at > now() - ($2 || ' minutes')::interval`,
    [state, String(STATE_TTL_MIN)]
  );
  return rowCount === 1;
}

async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: basicAuth(),
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body: new URLSearchParams(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    throw new Error(`Reddit token exchange failed: ${body.error || res.status} ${body.message || ""}`.trim());
  }
  return body;
}

// Associated data for the two encrypted columns (see token_crypto.encrypt).
const AAD_REFRESH = "reddit_oauth.refresh_token";
const AAD_ACCESS = "reddit_oauth.access_token";

async function saveTokens(body, connectedBy) {
  if (!tokens.keyConfigured()) throw new Error(tokens.NO_KEY);
  const expiresAt = new Date(Date.now() + (Number(body.expires_in) || 3600) * 1000);
  const old = body.refresh_token ? null : await saved();
  const row = {
    refresh_token: body.refresh_token ? tokens.encrypt(body.refresh_token, AAD_REFRESH) : old.refresh_token,
    access_token: tokens.encrypt(body.access_token, AAD_ACCESS),
    expires_at: expiresAt, scope: body.scope || old?.scope,
    connected_at: old?.connected_at || new Date(), connected_by: connectedBy || old?.connected_by,
  };
  await files.put(key, Buffer.from(JSON.stringify(row)));
}

async function handleCallback({ code, state, error }) {
  if (error) throw new Error(`Reddit returned: ${error}`);
  if (!(await consumeState(state))) {
    throw new Error("Invalid or expired state — start again from /api/reddit/connect.");
  }
  if (!code) throw new Error("Missing authorization code.");
  const body = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI });
  if (!body.refresh_token) {
    throw new Error("Reddit returned no refresh token (duration=permanent not honored?).");
  }
  await saveTokens(body, "oauth-callback");
  return { scope: body.scope };
}

async function accessToken() {
  const row = await saved();
  if (!row) throw new Error("Reddit not connected — open /api/reddit/connect in the dashboard.");
  const refresh = tokens.decrypt(row.refresh_token, AAD_REFRESH);
  if (!tokens.isEncrypted(row.refresh_token)) throw new Error("Reconnect Reddit");
  if (row.access_token && tokens.isEncrypted(row.access_token) && new Date(row.expires_at).getTime() - Date.now() > 60_000) {
    return tokens.decrypt(row.access_token, AAD_ACCESS);
  }
  const body = await tokenRequest({ grant_type: "refresh_token", refresh_token: refresh });
  await saveTokens(body, null);
  return body.access_token;
}

async function validate({method,path,body}) {
  const account=adAccountId();
  if (!account || !["PATCH","POST","DELETE"].includes(method) || typeof path!=="string" ||
      !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)+$/.test(path)) throw Error("Invalid Reddit account or write path");
  const [,kind,id,child] = path.split("/");
  if (kind==="ad_accounts") {
    if (id!==account || !child) throw Error("Use a path below the selected account");
  } else {
    if (!["ads","campaigns","ad_groups","creatives"].includes(kind)) throw Error("Unsupported Reddit object");
    const {data}=await api("GET",`/${kind}/${id}`);
    if (data?.ad_account_id!==account) throw Error("Reddit object belongs to another account");
  }
  JSON.stringify(body,(key,value)=>{
    if (/token|authorization|secret|password/i.test(key)) throw Error("Do not include credentials");
    if (key==="ad_account_id" && value!==account) throw Error("Account mismatch");
    return value;
  });
  return {channel:"reddit",method,path,body:body??null,account};
}
async function api(method,path,payload) {
  if (method!=="GET") throw Error("Stage a Reddit launch for approval");
  return request(method,path,payload,await module.exports.accessToken());
}
async function push(pkg) {
  const {method,path,body,account}=await validate(pkg);
  if (pkg.account!==account) throw Error("Reddit account changed");
  if (!require("./actions").live("manual")) return {dryRun:true,method,path,body};
  const token=await module.exports.accessToken();
  const result=await require("./actions").send("reddit",account,"manual",path,{method,body},
    ()=>request(method,path,body,token));
  return {adId:method==="POST"?result.data?.id:null,dryRun:false};
}
async function request(method,path,payload,token) {
  const res = await fetch(`${API}${path}`, {
    method, redirect: "error",
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": USER_AGENT,
      ...(payload ? { "Content-Type": "application/json" } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Reddit Ads API ${method} ${path} → ${res.status}: ${JSON.stringify(body).slice(0, 400)}`);
    err.sent = res.status >= 500 || [408,409].includes(res.status) ? null : false;
    throw err;
  }
  return body;
}

// READ-ONLY connection check: who we are + the ad account we're scoped to.
async function verify() {
  if (!configured()) return { ok: false, error: NOT_CONFIGURED };
  try {
    const rows = [await saved()];
    if (!rows[0]) return { ok: false, error: "not connected — visit /api/reddit/connect", redirectUri: REDIRECT_URI };
    const me = await api("GET", "/me");
    if (!adAccountId()) return { ok: false, error: "REDDIT_AD_ACCOUNT_ID not set" };
    const account = await api("GET", `/ad_accounts/${adAccountId()}`);
    return { ok: true, scope: rows[0].scope, connectedAt: rows[0].connected_at, me: me.data, account: account.data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = {
  REDIRECT_URI,
  configured,
  adAccountId,
  startAuthorization,
  handleCallback,
  accessToken,
  api, validate, push,
  verify,
};
