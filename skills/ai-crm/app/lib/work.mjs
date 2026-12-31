// The ranked jobs. The planner picks which ones run; a person never turns one on or off.
// Inside the CRM a job acts (fields, signals, tasks, with proof). Anything a customer would see is a draft that waits
// in the CRM for a person: this version never sends, and it has no right to write in a mailbox.
import * as db from "./db.mjs";
import { chatJson, findNews, findPerson, findCompany, FAST, BEST } from "./tools.mjs";
import { setField, journal, step } from "./records.mjs";
import { ask } from "./organize.mjs";
import { low, clip, day, domainOf, FREE_MAIL } from "./util.mjs";

const voice = (s, rules) => `You write for ${s.company.name || "our company"}${s.company.pitch ? `: ${s.company.pitch}` : ""}.
Write like a busy, friendly salesperson: short, plain words, no hype, no "I hope this finds you well", no bullet lists, under 110 words.
Use only facts from the thread and notes given. Never invent a price, a date or a feature. Sign with the sender's first name only.
${rules.length ? `Standing instructions from the team:\n${rules.map((r) => `- ${r}`).join("\n")}` : ""}`;
const rulesOf = async () => (await db.all(`SELECT text FROM instructions WHERE active ORDER BY id`)).map((r) => r.text);
const timeline = async (company_id, n = 10, cap = 1200) => (await db.all(`SELECT kind, direction, at, subject, body FROM activities WHERE company_id = ? AND kind IN ('email','meeting','transcript') AND at <= now() ORDER BY at DESC LIMIT ?`, company_id, n))
  .reverse().map((a) => `${day(a.at)} ${a.kind}${a.direction ? ` (${a.direction === "out" ? "we wrote" : "they wrote"})` : ""} "${a.subject || ""}": ${clip(a.body, a.kind === "transcript" ? cap * 4 : cap)}`).join("\n\n");

// ---------- drafts ----------
// Save a draft. When the work is run again after a crash, the draft of the first run stays (the new text is dropped).
export async function mailDraft({ kind, deal_id = null, company_id = null, person_id = null, member_id = null, to, subject, body, thread_id = null, why = null, run_id = null, work_item_id = null }) {
  const d = work_item_id ? await db.one(`SELECT id, run_id FROM drafts WHERE work_item_id = ? AND kind = ? ORDER BY id LIMIT 1`, work_item_id, kind) : null;
  if (!d) return db.insert("drafts", { kind, deal_id, company_id, person_id, member_id, to_email: to, subject, body, thread_id, status: "local", why, run_id, work_item_id });
  // It belongs to the run that finishes the work, so undo of that run takes it away.
  if (run_id && d.run_id !== run_id) await db.update("drafts", d.id, { run_id });
  return d.id;
}

// ---------- enrichment: cheapest first, stop at the first good answer ----------
// Fills only empty fields. Never writes over a value a person verified (setField guards that too).
const nameKey = (s) => low(s).replace(/\b(inc|llc|ltd|gmbh|corp|corporation|company|co|group|holdings?|the)\b/g, "").replace(/[^a-z0-9]/g, "");
const sameName = (a, b) => { const x = nameKey(a), y = nameKey(b); return !x || !y || x.includes(y) || y.includes(x); };
export async function enrichPerson(person_id, { run_id = null } = {}) {
  const p = await db.byId("people", person_id);
  if (!p?.email || p.is_private) return { skipped: true };
  const got = (await findPerson(p.email, { second: !!(await db.settings()).second_source, ref: `enr-p-${p.email}-${day().slice(0, 7)}`, run_id })) || {};
  const src = { by: "employee", run_id, proof: "Enrichment: a public profile found by their email address", confidence: 0.7 };
  let filled = 0;
  for (const f of ["title", "linkedin"]) if (got[f] && !p[f]) filled += (await setField("people", p.id, f, String(got[f]).slice(0, 200), src)).changed ? 1 : 0;
  const work = !FREE_MAIL.has(domainOf(p.email)), co = p.company_id && (await db.byId("companies", p.company_id));
  const own = new Set([co?.domain, ...(co?.domains || []), domainOf(p.email)].map(low));
  if (work && co && got.company && !p.gone && !sameName(got.company, co.name) && !sameName(got.company, String(co.domain).split(".")[0])) {
    // The profile names another employer. With that company's own web address it is a fact; a name alone can be a
    // parent company or an old profile, so then a person is asked.
    if (got.companyDomain && !own.has(low(got.companyDomain))) {
      const r = await db.run(`INSERT INTO signals (company_id, person_id, type, text, source, weight, dedupe, run_id) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (dedupe) DO NOTHING`,
        co.id, p.id, "person_left", `${p.name} now works at ${got.company}. A risk on this account, and a warm path into the new one.`, "enrichment", 3, `moved:${p.id}:${low(got.companyDomain)}`, run_id);
      if (r.changes) await setField("people", p.id, "gone", true, { ...src, proof: `Their public profile lists ${got.company} as the current employer.` });
    } else if (!got.companyDomain) await ask({ question: `Did ${p.name} leave ${co.name}?`, context: `Their public profile lists ${clip(got.company, 120)} as the employer. It can also be a parent company or an old profile.`, tbl: "people", rec_id: p.id, options: ["Yes, they left", "No, still there"], kind: "person_left", run_id });
  }
  // The company once: size, industry, place.
  if (work && co?.domain && !co.enriched_at && !(co.size && co.industry && co.location)) {
    const x = (await findCompany(co.domain, { ref: `enr-c-${co.domain}`, run_id })) || {};
    const facts = { industry: x.industry, size: x.size || (x.employees ? String(x.employees) : null), location: [x.city, x.state, x.country].filter(Boolean).join(", ") };
    const from = { ...src, proof: "Enrichment: a company database, found by their web address" };
    for (const f of ["size", "industry", "location"]) if (facts[f] && !co[f]) filled += (await setField("companies", co.id, f, String(facts[f]).slice(0, 120), from)).changed ? 1 : 0;
    // The name was only guessed from the web address: the real one is better.
    if (x.name && co.name && low(co.name).replace(/\s/g, "") === low(co.domain).split(".")[0].replace(/[-_]/g, "")) await setField("companies", co.id, "name", String(x.name).slice(0, 120), from);
    const now = new Date();
    await db.update("companies", co.id, { enriched_at: now });
    await journal(run_id, "companies", co.id, "enriched_at", co.enriched_at, now);
  }
  const now = new Date();
  await db.update("people", p.id, { enriched_at: now });
  await journal(run_id, "people", p.id, "enriched_at", p.enriched_at, now);
  return { filled };
}
// Inside a bigger job enrichment and news are a help, not a must: when a source is down, or too dear for what is left,
// the job goes on without it.
const help = (what, p, none) => p.catch((e) => { console.error(`${what}: ${e.message}`); return none; });
const tryEnrich = (id, run_id) => help("enrich", enrichPerson(id, { run_id }), {});

// ---------- jobs ----------
export const JOBS = {
  // A new person wrote to us: who are they, do they fit, and a first reply ready to send.
  async lead_response(w, run_id) {
    const p = await db.byId("people", w.rec_id);
    if (!p) return { skipped: "person gone" };
    const [s, rules, co, pb] = [await db.settings(), await rulesOf(), p.company_id && (await db.byId("companies", p.company_id)), await db.one(`SELECT body FROM playbooks ORDER BY version DESC LIMIT 1`)];
    await tryEnrich(p.id, run_id);
    const fresh = await db.byId("people", p.id), co2 = co && (await db.byId("companies", co.id));
    const first = await db.one(`SELECT * FROM activities WHERE person_id = ? AND kind IN ('email','form') AND direction = 'in' ORDER BY at DESC LIMIT 1`, p.id);
    const { data, usd } = await chatJson({ kind: "email", pick: (d) => [d.subject, d.body], tag: "lead_response", system: `${voice(s, rules)}
Score how well this lead fits what we sell (0-100) with 2-3 short reasons, then write the first reply to their message.
${pb ? `Who buys from us: ${clip(JSON.stringify(pb.body), 900)}` : "We have no win history yet: judge fit from what we sell."}
JSON: {"fit":0,"reasons":[""],"subject":"","body":"","skip":false,"skip_reason":""}. Set skip true when this is not a sales lead (a vendor pitch, a job seeker, spam).`,
      prompt: `Lead: ${fresh.name} <${fresh.email}>, ${fresh.title || "title unknown"} at ${co2?.name || "unknown company"} (${[co2?.industry, co2?.size, co2?.location].filter(Boolean).join(", ") || "no firmographics"})
Their message (${first ? day(first.at) : ""}): "${first?.subject || ""}"\n${clip(first?.body, 2500)}` });
    await db.spend({ run_id, what: "lead response", usd });
    if (data.skip) { if (co2) await setField("companies", co2.id, "status", "other", { by: "employee", run_id, activity_id: first?.id || null, proof: data.skip_reason || "Their first message is not a sales lead." }); return { skipped: data.skip_reason || "not a lead" }; }
    if (co2) {
      await setField("companies", co2.id, "fit", data.fit, { by: "employee", run_id, activity_id: first?.id || null, proof: (data.reasons || []).join(" · ") || "Fit read from their first message.", confidence: 0.6 });
      await db.update("companies", co2.id, { fit_reasons: data.reasons || [] });
      await journal(run_id, "companies", co2.id, "fit_reasons", co2.fit_reasons, data.reasons || []);
    }
    const id = await mailDraft({ kind: "lead_response", company_id: co2?.id, person_id: p.id, member_id: first?.member_id, to: p.email, subject: data.subject || `Re: ${first?.subject || ""}`, body: data.body, thread_id: first?.thread_id, why: `New lead, fit ${data.fit}: ${(data.reasons || []).join("; ")}`, run_id, work_item_id: w.id });
    await step(run_id, `${fresh.name} (${co2?.name || fresh.email}): fit ${data.fit}, first reply drafted`, "people", p.id);
    return { fit: data.fit, draft_id: id };
  },

  // A deal went quiet, we owe them an answer, or we did not keep a promise: write the next email.
  async rescue(w, run_id) {
    const d = await db.byId("deals", w.rec_id);
    if (!d || d.status !== "open") return { skipped: "deal closed" };
    const [s, rules, co] = [await db.settings(), await rulesOf(), await db.byId("companies", d.company_id)];
    const promises = await db.all(`SELECT title, due, proof FROM tasks WHERE deal_id = ? AND kind = 'promise' AND status = 'open' ORDER BY due`, d.id);
    const sig = await db.all(`SELECT type, text FROM signals WHERE deal_id = ? ORDER BY at DESC LIMIT 8`, d.id);
    const last = await db.one(`SELECT * FROM activities WHERE company_id = ? AND kind = 'email' ORDER BY at DESC LIMIT 1`, co.id);
    const to = await db.one(`SELECT p.* FROM people p WHERE p.company_id = ? AND NOT p.gone AND NOT p.is_private ORDER BY (p.role = 'champion') DESC, (p.role = 'decision_maker') DESC, p.last_activity_at DESC NULLS LAST LIMIT 1`, co.id);
    if (!to) return { skipped: "no one to write to" };
    const { data, usd } = await chatJson({ kind: "email", pick: (d) => [d.subject, d.body], tag: "rescue", system: `${voice(s, rules)}
Write the one email that moves this deal now. If we owe them something, the email delivers it or says exactly when. If they went quiet, give them an easy next step (two time options, or one clear question). Do not say "just checking in".
JSON: {"subject":"","body":"","reason":"one line: why this email, now","needs_person":"" }. needs_person = a thing only a person can supply (a price, a file); leave "" when none; mark the place in the body with [BRACKETS].`,
      prompt: `Deal: ${d.name} · stage reason: ${d.why || "?"} · next step on file: ${d.next_step || "none"} · amount ${d.amount || "unknown"}
Why now: ${w.reason}
Promises we made and did not keep: ${promises.length ? JSON.stringify(promises) : "none"}
Signals: ${sig.map((x) => `${x.type}: ${x.text}`).join(" | ") || "none"}
Write to: ${to.name} <${to.email}> (${to.title || ""}${to.role ? `, ${to.role}` : ""})
Timeline:\n${await timeline(co.id, 8)}` });
    await db.spend({ run_id, what: "rescue draft", usd });
    const id = await mailDraft({ kind: "rescue", deal_id: d.id, company_id: co.id, person_id: to.id, member_id: d.owner_id || last?.member_id, to: to.email, subject: data.subject || `Re: ${last?.subject || d.name}`, body: data.body, thread_id: last?.thread_id, why: data.reason || w.reason, run_id, work_item_id: w.id });
    if (data.needs_person) await ask({ question: `${co.name}: the draft needs ${data.needs_person}`, context: "The place is marked in [BRACKETS] in the draft.", tbl: "deals", rec_id: d.id, run_id });
    await step(run_id, `${co.name}: draft to ${to.name} (${data.reason || w.reason})`, "deals", d.id);
    return { draft_id: id, to: to.email };
  },

  // A meeting is coming: the people, the history, the open objections and the news, on one page.
  async meeting_prep(w, run_id) {
    const m = await db.byId("activities", w.rec_id);
    if (!m || !m.company_id) return { skipped: "meeting gone" };
    const co = await db.byId("companies", m.company_id);
    const s = await db.settings();
    for (const p of await db.all(`SELECT id FROM people WHERE company_id = ? AND title IS NULL AND enriched_at IS NULL AND email = ANY(?::text[]) LIMIT 4`, co.id, (m.participants || []).map((x) => low(x.email)))) await tryEnrich(p.id, run_id);
    const news = (await help("news", findNews(co.name, { ref: `news-${low(co.name)}-${day()}`, run_id }), [])).slice(0, 6).map((n) => ({ title: n.title, date: n.date, link: n.url, snippet: n.snippet }));
    const people = await db.all(`SELECT name, email, title, role FROM people WHERE company_id = ? AND NOT gone LIMIT 12`, co.id);
    const sig = await db.all(`SELECT type, text, proof FROM signals WHERE company_id = ? ORDER BY at DESC LIMIT 12`, co.id);
    const deal = await db.one(`SELECT d.*, st.name AS stage FROM deals d LEFT JOIN stages st ON st.id = d.stage_id WHERE d.company_id = ? ORDER BY (d.status = 'open') DESC, d.id DESC LIMIT 1`, co.id);
    const { data, usd } = await chatJson({ model: BEST, tag: "meeting_prep", system: `You prepare a salesperson at ${s.company.name || "our company"} for a meeting. Be short and concrete. Use only the facts given; mark a news item only if it is clearly about this company (not a namesake).
JSON: {"headline":"one line: what this meeting must achieve","people":[{"name":"","note":""}],"where_we_are":"2 sentences","open_objections":[""],"promises_open":[""],"news":[{"title":"","why_it_matters":"","link":""}],"ask_them":["3 questions"],"watch_out":""}`,
      prompt: `Meeting: "${m.subject}" on ${new Date(m.at).toISOString()} with ${(m.participants || []).map((p) => p.email).join(", ")}
Company: ${co.name} (${[co.industry, co.size, co.location].filter(Boolean).join(", ")})
Deal: ${deal ? `${deal.name}, stage ${deal.stage}, amount ${deal.amount || "?"}, next step ${deal.next_step || "none"}, why: ${deal.why || ""}` : "none yet"}
People: ${JSON.stringify(people)}
Signals: ${sig.map((x) => `${x.type}: ${x.text}`).join(" | ") || "none"}
News (may be a namesake): ${JSON.stringify(news)}
Timeline:\n${await timeline(co.id, 8)}` });
    await db.spend({ run_id, what: "meeting prep", usd });
    await db.run(`INSERT INTO activities (kind, ext_id, company_id, person_id, deal_id, member_id, at, subject, body, meta, organized_at, created_run) VALUES ('prep', ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, now(), ?)
      ON CONFLICT (kind, ext_id) DO UPDATE SET body = EXCLUDED.body, meta = EXCLUDED.meta`, `prep:${m.id}`, co.id, m.person_id, deal?.id || null, m.member_id, new Date(), `Prep: ${m.subject}`, data.headline || "", JSON.stringify({ meeting_id: m.id, meeting_at: m.at, brief: data }), run_id);
    await step(run_id, `${co.name}: brief ready for "${m.subject}"`, "companies", co.id);
    return { headline: data.headline };
  },

  // Outside signals on one account: news, and whether our contacts still work there.
  async signals(w, run_id) {
    const co = await db.byId("companies", w.rec_id);
    if (!co) return { skipped: "company gone" };
    let found = 0;
    {
      const news = await findNews(co.name, { ref: `news-${low(co.name)}-${day()}`, run_id });
      if (news.length) {
        const { data, usd } = await chatJson({ model: FAST, tag: "signals", system: `News search results for a company. Keep only items that are clearly about THIS company (domain ${co.domain}${co.industry ? `, ${co.industry}` : ""}), not a namesake, and that matter to a seller: funding, acquisition, new executive, hiring push, layoffs, launch, expansion.
JSON: {"items":[{"i":0,"type":"funding|acquisition|leadership|hiring|layoffs|launch|expansion","text":"one sentence"}]}`, prompt: news.map((n, i) => `[${i}] ${n.title} · ${n.source || ""} · ${n.date || ""} · ${n.snippet || ""}`).join("\n") });
        await db.spend({ run_id, what: "signals", usd });
        for (const it of data.items || []) {
          const n = news[it.i];
          if (!n || !it.text) continue;
          found += (await db.run(`INSERT INTO signals (company_id, type, text, url, source, weight, dedupe, run_id) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (dedupe) DO NOTHING`, co.id, it.type, clip(it.text, 300), n.url, "news", ["funding", "leadership", "acquisition"].includes(it.type) ? 2.5 : 1.5, `news:${co.id}:${n.url}`, run_id)).changes;
        }
      }
    }
    for (const p of await db.all(`SELECT id FROM people WHERE company_id = ? AND role IN ('champion','decision_maker') AND NOT gone AND (enriched_at IS NULL OR enriched_at < now() - interval '30 days') LIMIT 3`, co.id)) {
      const before = await db.count(`SELECT COUNT(*)::int AS n FROM signals WHERE person_id = ? AND type = 'person_left'`, p.id);
      await tryEnrich(p.id, run_id);
      found += (await db.count(`SELECT COUNT(*)::int AS n FROM signals WHERE person_id = ? AND type = 'person_left'`, p.id)) - before;
    }
    const now = new Date();
    await db.update("companies", co.id, { signals_at: now });
    await journal(run_id, "companies", co.id, "signals_at", co.signals_at, now);
    if (found) await step(run_id, `${co.name}: ${found} outside signal${found > 1 ? "s" : ""}`, "companies", co.id);
    return { found };
  },

  // Fill what is missing on the people of one open deal.
  async enrich(w, run_id) {
    let filled = 0;
    for (const p of await db.all(`SELECT id FROM people WHERE company_id = ? AND title IS NULL AND enriched_at IS NULL AND NOT is_private LIMIT 8`, w.rec_id)) filled += (await enrichPerson(p.id, { run_id })).filled || 0;
    if (filled) await step(run_id, `Filled ${filled} missing fields`, "companies", w.rec_id);
    return { filled };
  },

  // Read the won and lost deals and rewrite the playbook. Stage win rates come from this company's own history.
  async winloss(w, run_id) {
    const closed = await db.all(`SELECT d.id, d.name, d.status, d.amount, d.source, d.why, d.summary, d.created_at, d.closed_at, c.name AS company, c.industry, c.size, c.location FROM deals d JOIN companies c ON c.id = d.company_id WHERE d.status IN ('won','lost') ORDER BY d.closed_at DESC NULLS LAST LIMIT 60`);
    if (closed.length < 2) return { skipped: "fewer than 2 closed deals" };
    const rows = [];
    for (const d of closed) {
      const people = await db.all(`SELECT p.title, p.role FROM people p JOIN deals dd ON dd.company_id = p.company_id WHERE dd.id = ? AND p.title IS NOT NULL LIMIT 5`, d.id);
      const sig = await db.all(`SELECT type, text FROM signals WHERE deal_id = ? AND type IN ('objection','competitor','budget','timeline','need','decision_maker') LIMIT 8`, d.id);
      rows.push({ ...d, days: d.closed_at ? Math.round((new Date(d.closed_at) - new Date(d.created_at)) / 864e5) : null, people, signals: sig.map((x) => `${x.type}: ${x.text}`) });
    }
    const { data, usd } = await chatJson({ model: BEST, tag: "winloss", system: `You study a company's won and lost deals and write its sales playbook. State only patterns the data shows; say "not enough data" when fewer than 3 deals show a pattern.
JSON: {"who_buys":"2 sentences: company type, size, the titles involved","titles":[""],"sources_that_win":[""],"common_objections":[{"objection":"","what_worked":""}],"what_wins":[""],"what_loses":[""],"typical_days_to_close":null,"confidence":"low|medium|high"}`, prompt: JSON.stringify(rows).slice(0, 60000) });
    await db.spend({ run_id, what: "win/loss learning", usd });
    const v = (await db.count(`SELECT COALESCE(MAX(version),0)::int AS n FROM playbooks`)) + 1;
    await db.insert("playbooks", { version: v, body: { ...data, deals_read: closed.length, won: closed.filter((d) => d.status === "won").length, lost: closed.filter((d) => d.status === "lost").length }, run_id });
    // Stage win rate = of the closed deals that reached a stage, the share that was won.
    const stages = await db.all(`SELECT * FROM stages WHERE kind = 'open' ORDER BY pos`);
    for (const st of stages) {
      const r = await db.one(`SELECT COUNT(*) FILTER (WHERE d.status = 'won')::int AS won, COUNT(*)::int AS n FROM deals d WHERE d.status IN ('won','lost') AND (d.stage_id = ? OR EXISTS (SELECT 1 FROM field_history h WHERE h.tbl = 'deals' AND h.rec_id = d.id AND h.field = 'stage_id' AND NOT h.undone AND (h.new = to_jsonb(?::int) OR h.old = to_jsonb(?::int))))`, st.id, st.id, st.id);
      if (r.n < 5) continue;
      const rate = Math.max(0.02, Math.min(0.95, r.won / r.n));
      await db.update("stages", st.id, { win_rate: rate });
      await journal(run_id, "stages", st.id, "win_rate", st.win_rate, rate);
    }
    // Written down with the run, like the playbook and the rates: undoing this run takes all three back.
    for (const d of await db.all(`SELECT id FROM deals WHERE status IN ('won','lost') AND NOT learned`)) {
      await db.update("deals", d.id, { learned: true });
      await journal(run_id, "deals", d.id, "learned", false, true);
    }
    await step(run_id, `Playbook v${v} written from ${closed.length} closed deals`);
    return { version: v, deals: closed.length };
  },
};
export const JOB_LABEL = { lead_response: "Lead response", rescue: "Follow-up drafts", meeting_prep: "Meeting prep", signals: "Outside signals", enrich: "Fill missing data", winloss: "Win / loss learning" };
