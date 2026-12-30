// Connections: each person signs in with their own account. Google (Gmail and Calendar, read-only) through OAuth;
// meeting notes with the API key of the person's own account there. What signs in is stored encrypted (vault.mjs) and
// is never shown, logged or open to a query. Nothing here can send or change anything outside the CRM.
import * as db from "./db.mjs";
import * as google from "./google.mjs";
import { NOTES } from "./notes.mjs";
import { seal, unseal, signState, readState, vaultReady, NO_KEY } from "./vault.mjs";
import { low, fail, domainOf, FREE_MAIL } from "./util.mjs";

// What this version can read.
export const APPS = {
  gmail: { kind: "mail", label: "Gmail", google: true },
  googlecalendar: { kind: "calendar", label: "Google Calendar", google: true },
  ...Object.fromEntries(Object.entries(NOTES).map(([k, v]) => [k, { kind: "notes", label: v.label, where: v.where }])),
};

export async function member(email, name = "") {
  const e = low(email) || "you@local"; // no login header (local run): one person
  const r = await db.one(`INSERT INTO members (email, name, role, last_seen) VALUES (?, ?, CASE WHEN (SELECT COUNT(*) FROM members) = 0 THEN 'admin' ELSE 'member' END, now())
    ON CONFLICT (email) DO UPDATE SET last_seen = now() RETURNING *`, e, name || e.split("@")[0]);
  return r;
}
// Who is "us": mail between only these people is internal and is not read.
// A business domain makes everybody on it one of us. A shared mail provider (gmail.com and the like) never
// does: a rep who connects a personal mailbox is one of us by that exact address only, so a buyer on the same
// provider is still a buyer.
export async function internal() {
  const s = await db.settings();
  const rows = await db.all(`SELECT email FROM members UNION SELECT account_email FROM connections WHERE account_email IS NOT NULL`);
  const emails = new Set(rows.map((r) => low(r.email)).filter((e) => e.includes("@")));
  const domains = new Set([...emails].map(domainOf).filter((d) => d && !FREE_MAIL.has(d)));
  const own = low(s.company.domain);
  if (own && !FREE_MAIL.has(own)) domains.add(own);
  return { emails, domains };
}
export const internalDomains = async () => (await internal()).domains;
export async function ours() {
  const { emails, domains } = await internal();
  return (email) => { const e = low(email); return emails.has(e) || domains.has(domainOf(e)); };
}

// ---------- sign-ins ----------
const callback = (origin) => `${origin}/oauth/google/callback`;
// What the Settings page needs to know: is Google ready, and which address must be on the OAuth client.
export const setup = (origin) => ({ google: google.googleReady(), vault: vaultReady(), redirect: origin ? callback(origin) : null });
export const keyOf = (c) => { const k = unseal(c.secret, `connection:${c.conn_id}`); if (!k) throw Object.assign(new Error("This sign-in cannot be read any more (TOKEN_KEY was changed). Connect it again in Settings."), { code: "SIGNED_OUT" }); return k; };

async function save({ member_id, toolkit, conn_id, secret, account_email = null }) {
  const row = { member_id, kind: APPS[toolkit].kind, toolkit, conn_id, name: APPS[toolkit].label, status: "active", account_email, secret: seal(secret, `connection:${conn_id}`), last_error: null };
  const had = await db.one(`SELECT id FROM connections WHERE conn_id = ?`, conn_id);
  const id = had ? (await db.update("connections", had.id, row), had.id) : await db.insert("connections", row);
  google.forget(conn_id);
  return id;
}
// Google: returns { url } to open. The answer comes back to /oauth/google/callback (finishGoogle).
// A meeting notes tool: `key` is checked with one free call and saved. Returns { active: true }.
export async function start({ member_id, toolkit, key, origin }) {
  if (toolkit === "google" || APPS[toolkit]?.google) {
    if (!vaultReady()) throw fail(503, NO_KEY);
    if (!google.googleReady()) throw fail(503, `Google is not set up yet. Make an OAuth client of the type "Web application" with the redirect address ${origin ? callback(origin) : "https://<this app>/oauth/google/callback"}, and set the secrets GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET.`);
    if (!origin) throw fail(400, "Open Settings in the browser to connect Google.");
    const m = await db.byId("members", member_id);
    return { url: google.signInUrl({ redirect: callback(origin), state: signState(member_id), hint: /@local$/.test(m.email) ? null : m.email }) };
  }
  const tool = NOTES[toolkit];
  if (!tool) throw fail(400, `This version cannot read ${toolkit || "that"} yet.`);
  key = String(key || "").trim();
  if (!key) throw fail(400, `Paste the API key of ${tool.label} (${tool.where}).`);
  if (!vaultReady()) throw fail(503, NO_KEY);
  let account_email;
  try { account_email = await tool.check(key); } catch (e) { throw fail(400, `${tool.label} did not accept the key. ${String(e.message).slice(0, 200)}`); }
  return { id: await save({ member_id, toolkit, conn_id: `${toolkit}:${member_id}`, secret: key, account_email: low(account_email) || null }), active: true };
}
// The person is back from Google. The state is signed and names who asked, so nobody can plant their own mailbox
// in another person's CRM login.
export async function finishGoogle({ member_id, query, origin }) {
  if (readState(query.state)?.member_id !== member_id) throw fail(400, "This sign-in link is too old or belongs to another person. Press Connect again.");
  if (query.error || !query.code) throw fail(400, query.error === "access_denied" ? "You closed the Google sign-in, so nothing was connected." : `Google said: ${String(query.error || "no code").slice(0, 80)}`);
  let r;
  try { r = await google.exchange(query.code, callback(origin)); }
  catch (e) { throw fail(400, e.code === "SIGNED_OUT" ? "This sign-in was used already or took too long. Press Connect again." : e.message); }
  if (!r.apps.length) throw fail(400, "No box was ticked on Google's page, so there is nothing to read. Press Connect again and tick Gmail, Calendar or both.");
  if (!r.refresh || !r.email.includes("@")) throw fail(400, "Google did not give a lasting sign-in. Press Connect again.");
  for (const toolkit of r.apps) await save({ member_id, toolkit, conn_id: `${toolkit}:${r.email}`, secret: r.refresh, account_email: r.email });
  await db.audit((await db.byId("members", member_id)).email, "connect_google", null, null, { account: r.email, apps: r.apps });
  return r.apps;
}
export const list = () => db.all(`SELECT c.id, c.kind, c.toolkit, c.name, c.status, c.account_email, c.last_sync, c.last_error, c.created_at, c.member_id, m.email AS member_email
  FROM connections c LEFT JOIN members m ON m.id = c.member_id ORDER BY c.id`);
// Remove a connection. What it already read stays. Google is told to end the sign-in when the last of the two (mail,
// calendar) of that account goes; an API key can only be ended in the tool itself.
export async function remove(id) {
  const c = await db.byId("connections", id);
  if (!c) return { ok: true, gone: true }; // a second click, or another tab removed it first
  await db.run(`DELETE FROM connections WHERE id = ?`, id);
  google.forget(c.conn_id);
  if (!APPS[c.toolkit]?.google) return { ok: true, note: `Removed, and its key is deleted here. You can also delete the key in ${c.name}.` };
  if (await db.count(`SELECT COUNT(*)::int AS n FROM connections WHERE account_email = ? AND toolkit IN ('gmail','googlecalendar')`, c.account_email)) return { ok: true, note: `Removed. The other Google connection of ${c.account_email} still works.` };
  try { await google.revoke(keyOf(c)); return { ok: true, signed_out: true, note: "Removed, and signed out at Google." }; }
  catch { return { ok: true, note: "Removed here, but Google did not confirm the sign-out. You can end it at myaccount.google.com/connections." }; }
}
