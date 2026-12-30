// Offline demo: the whole UI on http://localhost:4380 with sample data, an in-memory database and no paid calls.
// offline.mjs stands in for the internet, so "Ask" answers from a few canned queries, drafts are short, and Google
// cannot be connected.
//   node demo.mjs            (PORT=4380 by default)
process.env.PGLITE_DIR ||= "memory";
process.env.PORT ||= "4380";
const { world, install } = await import("./offline.mjs");
install();
process.env.GOOGLE_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_SECRET = "";

const SQL = [
  [/no contact|quiet|stalled|10 days/i, { title: "Open deals with no contact in 10 days", chart: { type: "bar", x: "company", y: "days_quiet" }, sql: `SELECT c.name AS company, d.name AS deal, d.amount, EXTRACT(DAY FROM now() - d.last_activity_at)::int AS days_quiet FROM deals d JOIN companies c ON c.id = d.company_id WHERE d.status = 'open' AND d.last_activity_at < now() - interval '10 days' ORDER BY 4 DESC` }],
  [/source/i, { title: "Win rate by lead source", chart: { type: "bar", x: "source", y: "win_rate_pct" }, sql: `SELECT COALESCE(source, 'unknown') AS source, COUNT(*) FILTER (WHERE status = 'won')::int AS won, COUNT(*) FILTER (WHERE status = 'lost')::int AS lost, ROUND(100.0 * COUNT(*) FILTER (WHERE status = 'won') / NULLIF(COUNT(*) FILTER (WHERE status IN ('won','lost')), 0))::int AS win_rate_pct FROM deals GROUP BY 1 ORDER BY 2 DESC` }],
  [/objection|lost/i, { title: "Objections and risks on lost deals", chart: { type: "none" }, sql: `SELECT c.name AS company, g.type, g.text FROM signals g JOIN deals d ON d.id = g.deal_id JOIN companies c ON c.id = d.company_id WHERE d.status = 'lost' AND g.type IN ('objection','risk','competitor') ORDER BY g.at DESC` }],
  [/signal/i, { title: "New signals by company, last 7 days", chart: { type: "bar", x: "company", y: "signals" }, sql: `SELECT c.name AS company, COUNT(*)::int AS signals FROM signals g JOIN companies c ON c.id = g.company_id WHERE g.at > now() - interval '7 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 12` }],
  [/./, { title: "Open pipeline by stage", chart: { type: "bar", x: "stage", y: "value" }, sql: `SELECT st.name AS stage, COUNT(*)::int AS deals, COALESCE(SUM(d.amount), 0)::float8 AS value FROM deals d JOIN stages st ON st.id = d.stage_id WHERE d.status = 'open' GROUP BY st.name, st.pos ORDER BY st.pos` }],
];
world.llm = ({ tag, prompt }) => {
  if (tag === "brief") return { headline: "Harbor Freight Lines is waiting on your reply, and Meridian meets you tomorrow with the contract open." };
  if (tag === "ask_sql") return SQL.find(([re]) => re.test(prompt))[1];
  if (tag === "ask_answer") {
    const n = Number(/Rows \((\d+)\)/.exec(prompt)?.[1] || 0);
    return { answer: n ? `${n} ${n === 1 ? "row matches" : "rows match"}. The table has the detail. (Demo mode: a real install writes this sentence from the rows.)` : "Nothing matches." };
  }
  if (tag === "ask_record") return { answer: "Demo mode has no model. A real install answers from this account's emails, meetings and notes, with the quote." };
  if (tag === "outcomes") {
    const outcomes = [], n = /\d+/.exec(prompt)?.[0];
    if (/meeting/i.test(prompt)) outcomes.push({ key: "meetings", label: n ? `${n} qualified meetings a month` : "More qualified meetings", target: Number(n) || null, unit: "meetings/month" });
    if (/stuck|stall|fast/i.test(prompt)) outcomes.push({ key: "velocity", label: "No deal stuck", target: null, unit: "days" });
    if (!outcomes.length) outcomes.push({ key: "win_rate", label: prompt.slice(0, 60), target: null, unit: null });
    return { outcomes, monthly_usd: null, quiet_days: null, instructions: [] };
  }
  if (tag === "rescue" || tag === "lead_response") return { subject: "Following up", body: "Hi,\n\nA short note to pick this back up. (Demo mode: a real install writes this from the thread.)\n\nThanks", why: "Demo draft", fit: 70, reasons: ["Demo mode"], skip: false };
  if (tag === "meeting_prep") return { headline: "Demo prep", where_we_are: "Demo mode has no model.", people: [], open_objections: [], ask_them: [], news: [], watch_out: "" };
  return {};
};

const db = await import("./lib/db.mjs");
await db.open();
const { member } = await import("./lib/connect.mjs");
const { act } = await import("./lib/actions.mjs");
const me = await member(null, null), ctx = { by: me.email, member: me, token: null };
if (!(await act("status", {}, ctx)).sample) await act("load_sample", {}, ctx);
await import("./server.mjs");
console.log(`Demo with sample data: http://localhost:${process.env.PORT}`);
