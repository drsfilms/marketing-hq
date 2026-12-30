// Gmail and Google Calendar with the person's own sign-in (OAuth). One consent covers both, read-only: with these
// scopes Google lets nobody write, change or send anything. Needs a Google OAuth client of the type "Web application"
// (secrets GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET). Calls are free.
// Checked 2026-12-30: developers.google.com/identity/protocols/oauth2/web-server, /workspace/gmail/api/reference/quota,
// /workspace/calendar/api/v3/reference/events/list.
import { timing } from "@app/client";
import { unseal, vaultReady } from "./vault.mjs";

export const SCOPES = { gmail: "https://www.googleapis.com/auth/gmail.readonly", googlecalendar: "https://www.googleapis.com/auth/calendar.events.readonly" };
const client = () => ({ id: process.env.GOOGLE_OAUTH_CLIENT_ID?.trim(), secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() });
export const googleReady = () => Boolean(client().id && client().secret && vaultReady());
const sleep = (s) => new Promise((r) => setTimeout(r, s * timing.second));
const signedOut = () => Object.assign(new Error("Google signed this account out. Connect it again in Settings."), { code: "SIGNED_OUT" });

export const signInUrl = ({ redirect, state, hint }) => `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
  client_id: client().id, redirect_uri: redirect, response_type: "code", scope: ["openid", "email", ...Object.values(SCOPES)].join(" "),
  access_type: "offline", prompt: "consent", state, ...(hint && { login_hint: hint }) })}`;

async function tokenCall(form, path = "token") {
  for (let n = 0; ; n++) {
    let res, d;
    try { res = await fetch(`https://oauth2.googleapis.com/${path}`, { method: "POST", body: new URLSearchParams(form), signal: AbortSignal.timeout(20_000) }); d = await res.json().catch(() => ({})); }
    catch (e) { if (n >= 2) throw new Error(`Google sign-in cannot be reached: ${e.cause?.code || e.message}`); }
    if (res?.ok) return d;
    if (d?.error === "invalid_grant") throw signedOut();
    if (res && res.status < 500 && res.status !== 429) throw new Error(`Google sign-in ${res.status}: ${d.error_description || d.error || "refused"}`);
    if (res && n >= 2) throw new Error(`Google sign-in ${res.status}`);
    await sleep(1 + n * 2);
  }
}
/** The code Google sent back → { refresh, email, apps } (apps = what the person agreed to: a box can be left empty). */
export async function exchange(code, redirect) {
  const { id, secret } = client();
  const d = await tokenCall({ client_id: id, client_secret: secret, code, grant_type: "authorization_code", redirect_uri: redirect });
  // The id token came straight from Google over TLS, so its content is read without checking the signature again.
  let who = {}; try { who = JSON.parse(Buffer.from(String(d.id_token).split(".")[1], "base64url").toString("utf8")); } catch {}
  const granted = String(d.scope || "").split(" ");
  return { refresh: d.refresh_token, email: String(who.email || "").toLowerCase(), apps: Object.keys(SCOPES).filter((a) => granted.includes(SCOPES[a])) };
}
export const revoke = (refresh) => tokenCall({ token: refresh }, "revoke");

const access = new Map(); // conn_id → { token, until } or the promise of one
export const forget = (conn_id) => access.delete(conn_id);
async function accessToken(c) {
  const had = await access.get(c.conn_id);
  if (had && had.until > Date.now()) return had.token;
  const p = (async () => {
    const refresh = unseal(c.secret, `connection:${c.conn_id}`), { id, secret } = client();
    if (!refresh) throw Object.assign(new Error("This sign-in cannot be read any more (TOKEN_KEY was changed). Connect it again in Settings."), { code: "SIGNED_OUT" });
    if (!id || !secret) throw new Error("GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET are not set.");
    const d = await tokenCall({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: "refresh_token" });
    return { token: d.access_token, until: Date.now() + (Number(d.expires_in) || 3600) * 1000 - 120_000 };
  })();
  access.set(c.conn_id, p);
  try { return (await p).token; } catch (e) { access.delete(c.conn_id); throw e; }
}
// Gmail gives each person 6,000 units a minute (a list = 5, headers = 20, a full message = 60). Stay a little under it.
const MS_PER_UNIT = 60_000 / 5400, BURST_MS = 20_000, slots = new Map();
async function pace(who, units) {
  const now = Date.now(), at = Math.max(slots.get(who) || 0, now) + units * MS_PER_UNIT;
  slots.set(who, at);
  if (at - now > BURST_MS) await sleep((at - now - BURST_MS) / 1000);
}
/** GET one Google API address for a connection. Busy answers are asked again; Gmail says "too fast" with a 403. */
async function get(c, url, units = 0) {
  let renewed = false;
  for (let n = 0; ; n++) {
    if (units) await pace(c.conn_id, units);
    const token = await accessToken(c);
    let res, d = {};
    try { res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) }); d = await res.json().catch(() => ({})); }
    catch (e) { if (n >= 4) throw new Error(`Google cannot be reached: ${e.cause?.code || e.message}`); }
    if (res?.ok) return d;
    if (res?.status === 401 && !renewed) { renewed = true; forget(c.conn_id); continue; }
    const why = d.error?.message || `HTTP ${res?.status}`, reason = `${d.error?.errors?.[0]?.reason || ""} ${why}`;
    const busy = !res || res.status === 429 || res.status >= 500 || (res.status === 403 && /rate.?limit|quota exceeded/i.test(reason) && !/daily/i.test(reason));
    if (!busy || n >= 6) throw Object.assign(new Error(`Google: ${String(why).slice(0, 300)}`), { status: res?.status });
    await sleep(Math.min(64, 2 ** n) + Math.random());
  }
}

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const HEADERS = ["From", "To", "Cc", "Subject", "Date", "Message-ID", "List-Unsubscribe", "List-Id"];
export const gmail = {
  /** One page of message ids, newest first → { ids, next } */
  list: async (c, q, next, max = 100) => { const d = await get(c, `${GMAIL}/messages?${new URLSearchParams({ q, maxResults: String(max), ...(next && { pageToken: next }) })}`, 5); return { ids: (d.messages || []).map((m) => m.id), next: d.nextPageToken || null }; },
  headers: (c, id) => get(c, `${GMAIL}/messages/${encodeURIComponent(id)}?${new URLSearchParams([["format", "metadata"], ...HEADERS.map((h) => ["metadataHeaders", h])])}`, 20),
  message: (c, id) => get(c, `${GMAIL}/messages/${encodeURIComponent(id)}?format=full`, 60),
};
/** One page of the main calendar's events, repeats written out → { items, nextPageToken } */
export const events = (c, { from, to, next }) => get(c, `https://www.googleapis.com/calendar/v3/calendars/primary/events?${new URLSearchParams({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "250", ...(next && { pageToken: next }) })}`);
