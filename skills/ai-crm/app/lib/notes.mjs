// Meeting notes, with the API key each tool gives its own users. One reader per tool; all of them answer in the
// same shape. Calls are free (they are part of the person's plan with the tool). Checked 2026-12-30:
//   Fireflies  docs.fireflies.ai            every plan; the free plan allows 500 calls a day
//   Fathom     developers.fathom.ai
//   Granola    docs.granola.ai              Business plan, or Enterprise when an admin allows it
// page(key, { since, cursor }) → { items: [{ id, title, at, people: [{ email, name }], raw }], next }; `people` is null
// when the list does not say who was there. detail(key, item) → { people, text } with the text of the meeting.
import { http } from "@app/client";
import { parseAddress } from "./util.mjs";

const people = (list) => { const seen = new Set(); return list.map((p) => parseAddress(p)).filter((p) => p && !seen.has(p.email) && seen.add(p.email)); };
const call = (who, url, o) => http(url, { method: "GET", who, tries: 4, hints: { 401: ". The API key does not work.", 403: ". The API key does not work, or the plan has no API access." }, ...o });

const ff = async (key, query, variables) => {
  const d = await call("Fireflies", "https://api.fireflies.ai/graphql", { method: "POST", key, body: { query, variables } });
  if (d.errors?.length) throw new Error(`Fireflies: ${d.errors[0].message}`);
  return d.data;
};
const FF_PAGE = 50;
const fathom = (key, path, q = {}) => call("Fathom", `https://api.fathom.ai/external/v1${path}?${new URLSearchParams(q)}`, { headers: { "x-api-key": key } });
const granola = (key, path, q = {}) => call("Granola", `https://public-api.granola.ai/v1${path}?${new URLSearchParams(q)}`, { key });
const said = (rows, who, text = (s) => s.text) => (rows || []).map((s) => (text(s) ? `${who(s) ? `${who(s)}: ` : ""}${text(s)}` : "")).filter(Boolean).join("\n");

export const NOTES = {
  fireflies: {
    label: "Fireflies", where: "app.fireflies.ai → Settings → Developer settings",
    check: async (key) => (await ff(key, "{ user { email name } }")).user?.email || null,
    async page(key, { since, cursor }) {
      const skip = Number(cursor) || 0;
      const d = await ff(key, `query($limit: Int, $skip: Int, $fromDate: DateTime) { transcripts(limit: $limit, skip: $skip, fromDate: $fromDate) { id title date organizer_email participants meeting_attendees { email name displayName } } }`, { limit: FF_PAGE, skip, fromDate: new Date(since).toISOString() });
      const rows = d.transcripts || [];
      return { items: rows.map((t) => ({ id: t.id, title: t.title, at: new Date(Number(t.date) || t.date), people: people([...(t.meeting_attendees || []).map((a) => ({ email: a.email, name: a.name || a.displayName })), ...(t.participants || []).flatMap((p) => String(p).split(",")), t.organizer_email].filter(Boolean)) })), next: rows.length >= FF_PAGE ? skip + rows.length : null };
    },
    detail: async (key, m) => ({ people: m.people, text: said((await ff(key, `query($id: String!) { transcript(id: $id) { sentences { speaker_name text } } }`, { id: m.id })).transcript?.sentences, (s) => s.speaker_name) }),
  },
  fathom: {
    label: "Fathom", where: "fathom.video → Settings → API Access",
    check: async (key) => { await fathom(key, "/meetings"); return null; },
    async page(key, { since, cursor }) {
      const d = await fathom(key, "/meetings", { created_after: new Date(since).toISOString(), include_summary: "true", ...(cursor && { cursor }) });
      return { items: (d.items || []).map((m) => ({ id: m.recording_id, title: m.meeting_title || m.title, at: new Date(m.recording_start_time || m.scheduled_start_time || m.created_at), people: people([...(m.calendar_invitees || []), m.recorded_by].filter(Boolean)), summary: m.default_summary?.markdown_formatted })), next: d.next_cursor || null };
    },
    detail: async (key, m) => ({ people: m.people, text: said((await fathom(key, `/recordings/${encodeURIComponent(m.id)}/transcript`)).transcript, (s) => s.speaker?.display_name) || m.summary || "" }),
  },
  granola: {
    label: "Granola", where: "Granola → Settings → API (Business plan)",
    check: async (key) => { await granola(key, "/notes", { page_size: "1" }); return null; },
    async page(key, { since, cursor }) {
      const d = await granola(key, "/notes", { created_after: new Date(since).toISOString(), page_size: "30", ...(cursor && { cursor }) });
      return { items: (d.notes || []).map((n) => ({ id: n.id, title: n.title, at: new Date(n.created_at), people: null })), next: d.hasMore ? d.cursor : null };
    },
    // The first call says who was there, without the transcript: a private meeting's text is never fetched.
    who: async (key, m) => { const n = await granola(key, `/notes/${encodeURIComponent(m.id)}`), e = n.calendar_event || {}; m.summary = n.summary_text; if (e.scheduled_start_time) m.at = new Date(e.scheduled_start_time); return people([...(n.attendees || []), ...(e.invitees || []), n.owner].filter(Boolean)); },
    async detail(key, m) {
      let rows = null;
      try { rows = (await granola(key, `/notes/${encodeURIComponent(m.id)}`, { include: "transcript" })).transcript; }
      catch (e) { if (!/ 413 /.test(e.message)) throw e; } // too long for one answer: the summary is used
      return { people: m.people, text: [m.summary && `Summary: ${m.summary}`, said(rows, (s) => (s.speaker?.attribution === "me" ? "Us" : s.speaker?.attribution === "them" ? "Them" : ""))].filter(Boolean).join("\n\n") };
    },
  },
};
