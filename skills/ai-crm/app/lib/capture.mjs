// Capture (the floor, no LLM): mail, calendar and meeting notes arrive on timelines by themselves.
// Only threads and meetings with people outside the company are kept. Internal-only mail, machine mail and
// anything under a privacy rule are skipped and never stored.
import * as db from "./db.mjs";
import * as google from "./google.mjs";
import { NOTES } from "./notes.mjs";
import { lanes, LIMITS } from "./tools.mjs";
import { ours, keyOf } from "./connect.mjs";
import { personForEmail, step } from "./records.mjs";
import { privacyRules } from "./privacy.mjs";
import { low, clip, domainOf, parseAddress, parseAddressList, isRobot, isBounce, newText, stripHtml, emailsIn, daysAgo } from "./util.mjs";

const GMAIL_SKIP = "-category:promotions -category:social -category:updates -category:forums -in:chats -in:spam -in:trash";
const epoch = (d) => Math.floor(new Date(d).getTime() / 1000);

export async function context() {
  return { isUs: await ours(), isPrivate: await privacyRules() };
}
const outside = (list, ctx) => list.filter((p) => p && !ctx.isUs(p.email) && !isRobot(p.email));

// A thread or meeting with a person on the Never read list. It is not the same as "nobody outside the
// company is on it": a caller must never fall back to another link for it.
export const PRIVATE = Symbol("private");
// Link an activity to its people and company: the first outside person is the counterpart.
// Returns null when nobody outside the company is on it, and PRIVATE when it must not be stored.
async function link(parts, ctx, run_id) {
  const all = parts.filter(Boolean);
  // One private person hides the whole thread, also when they are only copied or are inside the company.
  if (all.some((p) => ctx.isPrivate(p.email))) return PRIVATE;
  const out = outside(all, ctx);
  if (!out.length) return null;
  const emails = out.map((p) => low(p.email));
  if (await db.one(`SELECT 1 AS x FROM people p WHERE p.is_private AND (p.email = ANY(?::text[]) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(p.emails) e WHERE e = ANY(?::text[]))) LIMIT 1`, emails, emails)) return PRIVATE;
  const people = [];
  try { for (const p of out.slice(0, 12)) people.push(await personForEmail(p.email, { name: p.name, run_id })); }
  catch (e) { if (e.private) return PRIVATE; throw e; }
  const main = people.find((p) => p.company_id) || people[0];
  return { person_id: main.id, company_id: main.company_id, people };
}
async function addActivity(row) {
  const r = await db.run(`INSERT INTO activities (kind, ext_id, thread_id, member_id, connection_id, company_id, person_id, at, direction, subject, body, participants, meta, created_run)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?::jsonb,?::jsonb,?) ON CONFLICT (kind, ext_id) DO NOTHING RETURNING id`,
    row.kind, String(row.ext_id), row.thread_id || null, row.member_id || null, row.connection_id || null, row.company_id || null, row.person_id || null,
    new Date(row.at), row.direction || null, clip(row.subject, 300), row.body || "", JSON.stringify(row.participants || []), JSON.stringify(row.meta || {}), row.run_id || null);
  if (r.rows[0] && row.company_id) await db.run(`UPDATE companies SET last_activity_at = GREATEST(COALESCE(last_activity_at, 'epoch'), ?) WHERE id = ?`, new Date(row.at), row.company_id);
  if (r.rows[0] && row.person_id) await db.run(`UPDATE people SET last_activity_at = GREATEST(COALESCE(last_activity_at, 'epoch'), ?) WHERE id = ?`, new Date(row.at), row.person_id);
  return r.rows[0]?.id || null;
}

// ---------- Gmail ----------
function gmailHeaders(m) {
  const h = Object.fromEntries((m.payload?.headers || []).map((x) => [low(x.name), x.value]));
  return { id: m.id, thread: m.threadId, mid: h["message-id"] || null, from: parseAddress(h.from), to: parseAddressList(h.to), cc: parseAddressList(h.cc), at: new Date(Number(m.internalDate) || h.date),
    subject: h.subject || "", labels: m.labelIds || [], list: !!(h["list-unsubscribe"] || h["list-id"]) };
}
// The text of a message: its plain part, else its HTML part as text. Attachments are not read.
export function gmailText(m) {
  const found = { "text/plain": "", "text/html": "" };
  const walk = (p) => { if (!p) return; if (p.mimeType in found && p.body?.data && !p.filename) found[p.mimeType] ||= Buffer.from(p.body.data, "base64url").toString("utf8"); for (const x of p.parts || []) walk(x); };
  walk(m.payload);
  return found["text/plain"].trim() || stripHtml(found["text/html"]) || stripHtml(m.snippet || "");
}
// Read one window of one mailbox, newest first. Returns { seen, kept, more, oldest }.
// First the headers (who wrote to whom); the text is fetched only for mail that is kept, so internal, private and
// machine mail is never downloaded. more: the read stopped at `max` with pages left; `oldest` is the time of the
// oldest message it saw, so the caller can read the rest of the window (after … oldest) later.
export async function gmailWindow(c, { after, before, max = 500, run_id, ctx }) {
  let next = null, seen = 0, kept = 0, oldest = null;
  const me = low(c.account_email || "");
  const q = `after:${epoch(after)}${before ? ` before:${epoch(before)}` : ""} ${GMAIL_SKIP}`;
  do {
    const page = await google.gmail.list(c, q, next);
    next = page.next;
    const had = new Map((await db.all(`SELECT ext_id, at FROM activities WHERE kind = 'email' AND ext_id = ANY(?::text[])`, page.ids)).map((r) => [r.ext_id, r.at]));
    const heads = new Map();
    await lanes(page.ids.filter((id) => !had.has(id)), 5, async (id) => {
      try { heads.set(id, gmailHeaders(await google.gmail.headers(c, id))); } catch (e) { if (e.status !== 404) throw e; } // deleted meanwhile
    });
    for (const id of page.ids) {
      seen++;
      const m = heads.get(id), at = m?.at || (had.has(id) && new Date(had.get(id)));
      if (!at || Number.isNaN(+at)) continue;
      if (!oldest || at < oldest) oldest = at;
      if (!m?.from) continue;
      const text = async () => { try { return gmailText(await google.gmail.message(c, id)); } catch (e) { if (e.status === 404) return null; throw e; } };
      if (isBounce(m.from.email, m.subject)) { await bounce({ ...m, body: (await text()) || "" }, ctx, run_id); continue; }
      if (m.list || isRobot(m.from.email)) continue;
      const out = m.from.email === me || m.labels.includes("SENT") || ctx.isUs(m.from.email);
      const parts = [m.from, ...m.to, ...m.cc];
      // The same message in the mailbox of a colleague is on the timeline already.
      if (m.mid && (await db.one(`SELECT 1 AS x FROM activities WHERE meta->>'mid' = ? LIMIT 1`, m.mid))) continue;
      const l = await link(out ? [...m.to, ...m.cc] : parts, ctx, run_id);
      if (!l || l === PRIVATE) continue;
      const body = await text();
      if (body === null) continue;
      if (await addActivity({ kind: "email", ext_id: m.id, thread_id: m.thread, member_id: c.member_id, connection_id: c.id, ...l, at: m.at, direction: out ? "out" : "in",
        subject: m.subject, body: clip(newText(body), 8000), participants: parts.map((p) => ({ email: p.email, name: p.name })), meta: { mid: m.mid }, run_id })) kept++;
    }
    if (seen >= max) break;
  } while (next);
  return { seen, kept, more: !!next, oldest };
}
// A bounce that says the person left is a signal on that person.
async function bounce(m, ctx, run_id) {
  const addr = emailsIn(m.body).find((e) => !ctx.isUs(e) && !isRobot(e));
  // Nothing is written about a person on the Never read list: no name, no address, no part of the bounce.
  if (!addr || ctx.isPrivate(addr)) return;
  const p = await db.one(`SELECT * FROM people WHERE email = ?`, addr);
  if (!p || p.is_private) return;
  const left = /no longer (with|at|works|employed)|left the (company|organi[sz]ation)|has left|user unknown|does not exist|address not found|account (is )?disabled/i.test(m.body);
  await db.run(`INSERT INTO signals (company_id, person_id, type, text, proof, source, weight, dedupe, run_id, at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (dedupe) DO NOTHING`,
    p.company_id, p.id, left ? "person_left" : "bounce", left ? `${p.name || addr} may have left the company: mail to ${addr} bounced.` : `Mail to ${addr} bounced.`, clip(m.body, 300), "mail", left ? 3 : 1, `bounce:${addr}`, run_id, m.at);
}

// ---------- Google Calendar ----------
// A meeting that will not happen: the row goes, and so do its prep page and the prep work that is still planned,
// so the brief and the planner stop treating it as an upcoming meeting.
async function dropMeeting(id) {
  await db.run(`DELETE FROM activities WHERE kind = 'prep' AND ext_id = ?`, `prep:${id}`);
  await db.run(`DELETE FROM work_items WHERE job = 'meeting_prep' AND tbl = 'activities' AND rec_id = ? AND status <> 'done'`, id);
  await db.run(`DELETE FROM activities WHERE id = ? AND kind = 'meeting'`, id);
}
export async function calendarWindow(c, { from, to, run_id, ctx }) {
  let next = null, kept = 0, removed = 0, complete = true;
  const seen = new Set();
  do {
    const d = await google.events(c, { from, to, next });
    next = d.nextPageToken || null;
    const items = d.items;
    if (!Array.isArray(items)) complete = false; // an answer with no list of events says nothing about what was cancelled
    for (const e of items || []) {
      const start = e.start?.dateTime || e.start?.date;
      if (!e.id) continue;
      const had = await db.one(`SELECT id, at, meta FROM activities WHERE kind = 'meeting' AND ext_id = ?`, String(e.id));
      if (e.status === "cancelled") { if (had && new Date(had.at) > new Date()) { await dropMeeting(had.id); removed++; } continue; }
      if (!start) continue;
      seen.add(String(e.id));
      const parts = (e.attendees || []).map((a) => parseAddress({ email: a.email, name: a.displayName })).filter(Boolean);
      const l = await link(parts, ctx, run_id);
      if (!l || l === PRIVATE) continue;
      const meta = { end: e.end?.dateTime || e.end?.date || null, link: e.hangoutLink || e.htmlLink || null, location: e.location || null, organizer: e.organizer?.email || null };
      if (had) {
        // A meeting that moved keeps its row; the count of moves is a signal.
        if (+new Date(had.at) !== +new Date(start)) await db.run(`UPDATE activities SET at = ?, meta = ?::jsonb WHERE id = ?`, new Date(start), JSON.stringify({ ...had.meta, ...meta, moved: (had.meta?.moved || 0) + 1 }), had.id);
        continue;
      }
      if (await addActivity({ kind: "meeting", ext_id: e.id, member_id: c.member_id, connection_id: c.id, ...l, at: start, subject: e.summary || "Meeting", body: clip(stripHtml(e.description || ""), 3000), participants: parts, meta, run_id })) kept++;
    }
  } while (next);
  // The whole window was read: an upcoming meeting of this calendar that is stored and is not in it any more
  // was cancelled or deleted. Past meetings stay: they were held.
  if (complete) {
    const lo = new Date(Math.max(+new Date(from), Date.now()));
    for (const m of await db.all(`SELECT id, ext_id FROM activities WHERE kind = 'meeting' AND connection_id = ? AND at > ? AND at < ?`, c.id, lo, new Date(to))) {
      if (!seen.has(String(m.ext_id))) { await dropMeeting(m.id); removed++; }
    }
  }
  return { kept, removed };
}

// ---------- Meeting notes (Fireflies, Fathom, Granola) ----------
// Is this transcript the calendar meeting `m`? A meeting that is only near in time is not enough: an internal or
// private call next to a customer meeting must not land on that customer's timeline.
const STOP = new Set(["meeting", "call", "sync", "with", "and", "the", "for", "notes", "intro", "zoom", "weekly", "catch"]);
const words = (t) => [...new Set(low(t).match(/[a-z0-9]{3,}/g) || [])].filter((w) => !STOP.has(w));
function sameMeeting(m, at, title, near) {
  const start = +new Date(m.at), end = +new Date(m.meta?.end || start + 3600e3), t = +at;
  const a = words(title), b = words(m.subject);
  if (a.length && b.length) {
    const shared = a.filter((w) => b.includes(w)).length;
    return shared >= Math.ceil(Math.min(a.length, b.length) / 2) && t >= start - 15 * 60e3 && t <= end + 30 * 60e3;
  }
  // No title to compare: the start times must agree, and no other meeting may start at that time.
  const close = (x) => Math.abs(+new Date(x.at) - t) <= 10 * 60e3;
  return close(m) && near.filter(close).length === 1;
}
// Returns { kept, complete, next }. complete = false: the pass hit its page limit; next = where a later pass goes on.
export async function notesWindow(c, { since, run_id, ctx, maxPages = 20, resume = null }) {
  const T = NOTES[c.toolkit], key = keyOf(c);
  let at = resume || { since: new Date(since).toISOString(), cursor: null }, kept = 0;
  for (let page = 0; ; page++) {
    if (page >= maxPages) return { kept, complete: false, next: at };
    const d = await T.page(key, at);
    for (const m of d.items) {
      if (!m.id || Number.isNaN(+m.at)) continue;
      const ext = `${c.toolkit}:${m.id}`;
      if (await db.one(`SELECT 1 AS x FROM activities WHERE kind = 'transcript' AND ext_id = ?`, ext)) continue;
      m.people ??= await T.who(key, m);
      const l = await link(m.people, ctx, run_id);
      if (l === PRIVATE) continue; // not stored, and its text is not even fetched
      const near = await db.all(`SELECT id, company_id, person_id, participants, subject, at, meta FROM activities WHERE kind = 'meeting' AND member_id = ? AND at BETWEEN ?::timestamptz - interval '3 hours' AND ?::timestamptz + interval '3 hours' ORDER BY ABS(EXTRACT(EPOCH FROM (at - ?::timestamptz)))`, c.member_id, m.at, m.at, m.at);
      const mtg = near.find((x) => sameMeeting(x, m.at, m.title, near)) || null;
      const to = l || (mtg ? { company_id: mtg.company_id, person_id: mtg.person_id } : null);
      if (!to) continue;
      const { text } = await T.detail(key, m);
      if (text.length < 80) continue;
      if (await addActivity({ kind: "transcript", ext_id: ext, member_id: c.member_id, connection_id: c.id, company_id: to.company_id, person_id: to.person_id, at: m.at, subject: m.title || "Meeting notes",
        body: clip(text, 60000), participants: m.people.length ? m.people : mtg?.participants || [], meta: { source: c.toolkit, meeting_activity: mtg?.id || null }, run_id })) kept++;
    }
    if (d.next == null || !d.items.length) return { kept, complete: true, next: null };
    at = { ...at, cursor: d.next };
  }
}

// ---------- all connections ----------
// since: read from the last sync (with one hour of overlap). First sync reads 14 days; `backfill` reads more.
// A window is "read" only when all of it was read. A busy mailbox is read newest first, 500 messages a pass;
// what is left of the window is kept on the connection (cursor.mail_backlog) and later runs go on with it, so
// moving last_sync never loses mail. Meeting notes that could not be read to the end do not move last_sync.
const MAIL_PASS = 500, BACKLOG_PASSES = 3;
export async function captureAll({ run_id = null, note = () => {} } = {}) {
  const ctx = await context();
  const out = { mail: 0, meetings: 0, notes: 0, removed: 0, errors: [] };
  for (const c of await db.all(`SELECT * FROM connections WHERE status = 'active' AND kind IN ('mail','calendar','notes') ORDER BY id`)) {
    const started = new Date();
    const since = c.last_sync ? new Date(new Date(c.last_sync) - 3600e3) : daysAgo(14);
    try {
      let last_sync = started, last_error = null, cursor = c.cursor || {};
      if (c.toolkit === "gmail") {
        let backlog = Array.isArray(cursor.mail_backlog) ? [...cursor.mail_backlog] : [];
        const r = await gmailWindow(c, { after: since, max: MAIL_PASS, run_id, ctx });
        out.mail += r.kept;
        if (r.more && r.oldest) backlog.unshift({ after: since.toISOString(), before: new Date(+r.oldest + 1000).toISOString() });
        // More mail, and no time to go on from: the window is not read, so it is read again next time.
        else if (r.more) { last_sync = c.last_sync || null; last_error = "This mailbox has more new mail than one pass could read."; }
        // Go on with what earlier passes left, newest window first.
        for (let i = 0; i < BACKLOG_PASSES && backlog.length; i++) {
          const w = backlog[0];
          const b = await gmailWindow(c, { after: new Date(w.after), before: new Date(w.before), max: MAIL_PASS, run_id, ctx });
          out.mail += b.kept;
          // No progress (a full pass inside one second): step over that second so the read always ends.
          const before = b.more && b.oldest ? new Date(Math.min(+b.oldest + 1000, +new Date(w.before) - 1000)) : null;
          if (before && before > new Date(w.after)) backlog[0] = { after: w.after, before: before.toISOString() };
          else backlog.shift();
        }
        cursor = { ...cursor, mail_backlog: backlog };
      } else if (c.toolkit === "googlecalendar") {
        const r = await calendarWindow(c, { from: c.last_sync ? daysAgo(2) : daysAgo(30), to: new Date(Date.now() + 21 * 864e5), run_id, ctx });
        out.meetings += r.kept; out.removed += r.removed;
      } else {
        // Older pages that earlier passes did not get to are kept on the connection and read first.
        const pending = Array.isArray(cursor.notes_backlog) ? [...cursor.notes_backlog] : [];
        if (pending.length) {
          const w = pending.shift();
          try { const b = await notesWindow(c, { since, resume: w, run_id, ctx }); out.notes += b.kept; if (!b.complete && b.next) pending.unshift(b.next); }
          catch (e) { if (e.code === "SIGNED_OUT") throw e; pending.unshift(w); last_error = `Could not go on with older meeting notes: ${String(e.message).slice(0, 160)}`; }
        }
        const r = await notesWindow(c, { since, run_id, ctx });
        out.notes += r.kept;
        if (!r.complete) pending.push(r.next); // the rest of the window is saved, so the time may move on
        cursor = { ...cursor, notes_backlog: pending };
      }
      await db.update("connections", c.id, { last_sync, last_error, cursor });
    } catch (e) {
      out.errors.push(`${c.name}: ${e.message}`);
      await db.update("connections", c.id, { last_error: String(e.message).slice(0, 300), ...(e.code === "SIGNED_OUT" && { status: "expired" }) });
    }
    note(`${out.mail} emails · ${out.meetings} meetings · ${out.notes} notes`);
  }
  if (run_id) await step(run_id, `Read ${out.mail} new emails, ${out.meetings} meetings and ${out.notes} meeting notes${out.removed ? `; ${out.removed} cancelled meetings removed` : ""}${out.errors.length ? ` (${out.errors.length} connection errors)` : ""}`);
  return out;
}
// Estimate before reading the past. Gmail lets one person read the headers of about 270 messages a minute.
export async function backfillEstimate(months) {
  const boxes = await db.count(`SELECT COUNT(*)::int AS n FROM connections WHERE status = 'active' AND toolkit = 'gmail'`);
  const max = boxes * months * 600;
  return { mailboxes: boxes, months, max_messages: max, max_minutes: Math.ceil((months * 600) / 150), limit_usd: LIMITS.backfill,
    note: `Downloading is free. Reading costs about $0.002 for a company with mail and $0.05 for one with meeting transcripts, and stops at $${LIMITS.backfill}; the hourly read goes on with what is left.` };
}
// Read the past, newest month first, so the first brief can come before the whole year is in.
export async function backfill({ months = 12, max = 600, run_id = null, note = () => {} } = {}) {
  const ctx = await context();
  const out = { mail: 0, meetings: 0, notes: 0, cut: 0, errors: [] };
  const open = new Set(); // connections whose past could not be read to the end
  const later = new Map(); // connection id → what this run did not get to; the hourly read goes on with it
  const boxes = await db.all(`SELECT * FROM connections WHERE status = 'active' AND kind IN ('mail','calendar','notes') ORDER BY id`);
  for (const c of boxes) {
    try {
      if (c.toolkit === "googlecalendar") out.meetings += (await calendarWindow(c, { from: daysAgo(months * 30.5), to: new Date(Date.now() + 30 * 864e5), run_id, ctx })).kept;
      else if (c.toolkit !== "gmail") {
        const r = await notesWindow(c, { since: daysAgo(months * 30.5), run_id, ctx, maxPages: 60 });
        out.notes += r.kept;
        if (!r.complete) { later.set(c.id, { ...(later.get(c.id) || {}), notes: [r.next] }); out.cut++; }
      }
    } catch (e) { open.add(c.id); out.errors.push(`${c.name}: ${e.message}`); }
  }
  for (let m = 0; m < months; m++) {
    for (const c of boxes.filter((x) => x.toolkit === "gmail")) {
      try { const r = await gmailWindow(c, { after: daysAgo((m + 1) * 30.5), before: m ? daysAgo(m * 30.5) : null, max, run_id, ctx }); out.mail += r.kept;
        if (r.more && r.oldest) { const l = later.get(c.id) || {}; later.set(c.id, { ...l, mail: [...(l.mail || []), { after: daysAgo((m + 1) * 30.5).toISOString(), before: new Date(+r.oldest + 1000).toISOString() }] }); out.cut++; }
        else if (r.more) { open.add(c.id); out.errors.push(`${c.name} month -${m}: more mail than one pass could read`); } }
      catch (e) { open.add(c.id); out.errors.push(`${c.name} month -${m}: ${e.message}`); }
    }
    note(`month ${m + 1}/${months} · ${out.mail} emails · ${out.meetings} meetings · ${out.notes} notes`);
  }
  for (const c of boxes) {
    const l = later.get(c.id);
    if (l) { const cur = (await db.byId("connections", c.id)).cursor || {}; await db.update("connections", c.id, { cursor: { ...cur, mail_backlog: [...(cur.mail_backlog || []), ...(l.mail || [])], notes_backlog: [...(cur.notes_backlog || []), ...(l.notes || [])] } }); }
    if (!open.has(c.id)) await db.update("connections", c.id, { last_sync: new Date() });
  }
  if (run_id) await step(run_id, `Backfill of ${months} months: ${out.mail} emails, ${out.meetings} meetings, ${out.notes} meeting notes${out.cut ? `. ${out.cut} busy stretches were not read to the end in this run (the newest items are in); the hourly read goes on with the rest` : ""}`);
  return out;
}
