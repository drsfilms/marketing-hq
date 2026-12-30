// A world without the internet for test.mjs and demo.mjs: Google, the meeting notes tools, the lookups and the
// models are answered here, in the shapes of the real APIs. Nothing is sent, nothing is spent, no key is needed.
// Not in the deployed image.
import { timing } from "@app/client";

export const world = {
  me: "rep@acme.test", // the account that signs in at Google
  scopes: null, // what the person ticks there; null = everything
  signedOut: false,
  mail: [], // { id, thread, from, to, cc, subject, text, at, sent, headers }
  events: [],
  notes: { fireflies: [], fathom: [], granola: [] }, // { id, title, at, people: [{ email, name }], text, speaker }
  down: new Set(), // providers that answer 503
  usage: { prompt_tokens: 1000, completion_tokens: 200 },
  llm: () => ({}), // ({ tag, system, prompt }) → the JSON answer (or a string)
  monid: () => null, // ({ provider, endpoint, body, query }) → the provider's answer; null = a 404
  price: { reversecontact: 0.01, apollo: 0.026, datalegion: 0.01, dataforseo: 0.002, crawl4ai: 0.00012, litescrape: 0.00015 },
  calls: [], // what was asked, in short
  log(kind, more = {}) { this.calls.push({ kind, ...more }); },
  count(kind) { return this.calls.filter((c) => c.kind === kind).length; },
};

// Which part of the app is asking? Read from its system text.
const TAGS = [["You keep a CRM true", "organize"], ["morning report", "brief"], ["prepare a salesperson", "meeting_prep"], ["Write the one email that moves this deal", "rescue"], ["Score how well this lead", "lead_response"],
  ["what they want. Turn it into outcomes", "outcomes"], ["writing ONE Postgres SELECT", "ask_sql"], ["Fix this Postgres SELECT", "ask_fix"], ["Answer the question from the rows", "ask_answer"], ["Answer a question about one account", "ask_record"],
  ["records exported from a CRM", "import"], ["Map each deal stage", "import_stages"], ["News search results", "signals"], ["won and lost deals", "winloss"]];
const tagOf = (system) => TAGS.find(([t]) => system.includes(t))?.[1] || "?";

const b64 = (s) => Buffer.from(s, "utf8").toString("base64url");
function gmailMessage(m, full) {
  const headers = [["From", m.from], ["To", m.to], ["Cc", m.cc], ["Subject", m.subject], ["Date", new Date(m.at).toUTCString()], ["Message-ID", m.mid || `<${m.id}@mail.test>`], ...Object.entries(m.headers || {})].filter(([, v]) => v).map(([name, value]) => ({ name, value }));
  return { id: m.id, threadId: m.thread, labelIds: [m.sent ? "SENT" : "INBOX"], internalDate: String(+new Date(m.at)), snippet: m.text.slice(0, 80),
    payload: { mimeType: "multipart/alternative", headers, ...(full && { parts: m.html ? [{ mimeType: "text/html", filename: "", body: { data: b64(m.html) } }] : [{ mimeType: "text/plain", filename: "", body: { data: b64(m.text) } }, { mimeType: "text/html", filename: "", body: { data: b64(`<p>${m.text}</p>`) } }] }) } };
}
const J = (o, status = 200) => Response.json(o, { status });
let run = 0;

async function answer(url, init) {
  const auth = new Headers(init.headers).get("authorization") || "", q = url.searchParams;
  const form = init.body instanceof URLSearchParams ? init.body : null, body = typeof init.body === "string" ? JSON.parse(init.body) : {};
  const at = url.hostname + url.pathname;
  if (at === "oauth2.googleapis.com/token") {
    world.log("token", { grant: form.get("grant_type") });
    if (world.signedOut || form.get("code") === "used") return J({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
    const all = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/calendar.events.readonly"];
    if (form.get("grant_type") === "authorization_code") return J({ access_token: "at", expires_in: 3599, refresh_token: `refresh-of-${world.me}`, scope: ["openid", ...(world.scopes || all)].join(" "), id_token: `x.${b64(JSON.stringify({ email: world.me }))}.x` });
    return J({ access_token: `at:${form.get("refresh_token")}`, expires_in: 3599 });
  }
  if (at === "oauth2.googleapis.com/revoke") { world.log("revoke", { token: form.get("token") }); return world.down.has("revoke") ? J({ error: "backend" }, 503) : J({}); }
  if (url.hostname === "gmail.googleapis.com") {
    if (!auth.startsWith("Bearer at")) return J({ error: { message: "no token" } }, 401);
    const id = url.pathname.split("/messages/")[1];
    if (!id) {
      const s = q.get("q"), after = Number(/after:(\d+)/.exec(s)?.[1] || 0) * 1000, before = Number(/before:(\d+)/.exec(s)?.[1] || 0) * 1000 || Infinity, from = Number(q.get("pageToken") || 0), n = Number(q.get("maxResults"));
      const all = world.mail.filter((m) => +new Date(m.at) >= after && +new Date(m.at) < before).sort((a, b) => new Date(b.at) - new Date(a.at));
      world.log("mail list");
      return J({ messages: all.slice(from, from + n).map((m) => ({ id: m.id, threadId: m.thread })), ...(from + n < all.length && { nextPageToken: String(from + n) }) });
    }
    const m = world.mail.find((x) => x.id === id), full = q.get("format") === "full";
    world.log(full ? "mail text" : "mail headers", { id });
    return m ? J(gmailMessage(m, full)) : J({ error: { message: "Not Found" } }, 404);
  }
  if (at.startsWith("www.googleapis.com/calendar/")) { world.log("events"); return J({ items: world.events }); }
  if (at === "api.fireflies.ai/graphql") {
    if (auth !== "Bearer good-key") return J({ errors: [{ message: "Invalid API key" }] }, 401);
    const v = body.variables || {}, list = world.notes.fireflies;
    if (/\buser\b/.test(body.query)) return J({ data: { user: { email: world.me, name: "Rep" } } });
    if (v.id) return J({ data: { transcript: { sentences: [{ speaker_name: "Dana", text: list.find((x) => x.id === v.id).text }] } } });
    world.log("fireflies list");
    return J({ data: { transcripts: list.slice(v.skip, v.skip + v.limit).map((x) => ({ id: x.id, title: x.title, date: +new Date(x.at), organizer_email: null, participants: (x.people || []).map((p) => p.email), meeting_attendees: [] })) } });
  }
  if (at.startsWith("api.fathom.ai/")) {
    if (new Headers(init.headers).get("x-api-key") !== "good-key") return J({ message: "Unauthorized" }, 401);
    const id = /recordings\/([^/]+)\/transcript/.exec(at)?.[1];
    if (id) return J({ transcript: [{ speaker: { display_name: "Dana" }, text: world.notes.fathom.find((x) => x.id === id).text, timestamp: "00:00:01" }] });
    return J({ items: world.notes.fathom.map((x) => ({ recording_id: x.id, title: x.title, recording_start_time: x.at, calendar_invitees: x.people || [], recorded_by: { email: world.me, name: "Rep" } })), next_cursor: null });
  }
  if (at.startsWith("public-api.granola.ai/")) {
    if (auth !== "Bearer good-key") return J({ message: "Unauthorized" }, 401);
    const id = at.split("/notes/")[1], x = id && world.notes.granola.find((y) => y.id === id);
    if (!id) return J({ notes: world.notes.granola.map((y) => ({ id: y.id, title: y.title, created_at: y.at })), hasMore: false });
    world.log(q.get("include") ? "granola text" : "granola who", { id });
    return J({ id, title: x.title, attendees: x.people, owner: { email: world.me }, summary_text: "", ...(q.get("include") && { transcript: [{ speaker: { attribution: "them" }, text: x.text }] }) });
  }
  if (url.hostname === "api.monid.ai") {
    const { provider, endpoint, input = {} } = body;
    if (url.pathname !== "/v1/run") return J({ message: "not in the offline world" }, 404);
    world.log(`${provider} ${endpoint}`, { input });
    const usd = world.price[provider] ?? 0.01, runId = `run-${++run}`;
    if (world.down.has(provider)) return J({ runId, status: "COMPLETED", cost: { value: 0 }, providerResponse: { httpStatus: 503, error: "down" } });
    const output = await world.monid({ provider, endpoint, body: input.body, query: input.queryParams });
    return output === null ? J({ runId, status: "COMPLETED", cost: { value: 0 }, providerResponse: { httpStatus: 404, error: "not found" } }) : J({ runId, status: "COMPLETED", output, cost: { value: usd }, providerResponse: { httpStatus: 200 } });
  }
  if (at.endsWith("/ai/v1/chat/completions")) {
    const system = body.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n"), prompt = body.messages.at(-1).content, tag = tagOf(system);
    world.log(`model ${tag}`, { model: body.model });
    if (tag === "?") throw new Error(`offline.mjs does not know this system text: ${system.slice(0, 120)}`);
    const a = await world.llm({ tag, system, prompt });
    return J({ model: body.model, choices: [{ message: { content: typeof a === "string" ? a : JSON.stringify(a) }, finish_reason: "stop" }], usage: world.usage });
  }
  throw new Error(`offline: nothing answers at ${at}`);
}

/** Replaces fetch for every address outside this computer, and sets test values for what the app wants to see. */
export function install() {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input?.url ?? input));
    if (["127.0.0.1", "localhost"].includes(url.hostname)) return real(input, init);
    try { return await answer(url, init); } catch (e) { console.error(e.message); return J({ message: e.message }, 418); }
  };
  timing.second = 0;
  Object.assign(process.env, { CLOUDFLARE_ACCOUNT_ID: "offline", TOKEN_KEY: "offline-only-0123456789-0123456789-abcdef", GOOGLE_OAUTH_CLIENT_ID: "offline-client", GOOGLE_OAUTH_CLIENT_SECRET: "offline-secret" });
  for (const k of ["MONID_API_KEY", "CLOUDFLARE_API_TOKEN", "DATABASE_URL"]) delete process.env[k];
}
