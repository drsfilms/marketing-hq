import { timing } from "@app/client";
import { coreEnv } from "../config";
import { stripHtml } from "./agent";

// Instantly's API v2 (https://developer.instantly.ai), called with the user's own key. It is not a Monid endpoint.
//
// Mail is the narrow part: 20 requests a minute for the whole workspace, and 3,000 bodies an hour. So lists ask for no
// bodies, a check leaves a pause between its requests, and a 429 is waited out as long as Instantly says.

const BASE_URL = "https://api.instantly.ai/api/v2";
/** A check asks for mail at most this often, which leaves room for the page. */
const PAUSE_S = 4;

export const instantlyConnected = (): boolean => Boolean(coreEnv().INSTANTLY_API_KEY);

/** job: a check, which may wait. page: somebody is looking at a spinner. */
export type Pace = "job" | "page";

/** `sent` says what a failed send means: false, it did not go out; null, nobody knows. */
export class InstantlyError extends Error {
  constructor(message: string, readonly status: number | null = null, readonly sent: false | null = false) {
    super(message);
  }
}

export interface InstantlyCampaign {
  id: string;
  name: string;
  status: number | null;
}

export interface InstantlyEmail {
  id: string;
  threadId: string;
  campaignId: string | null;
  lead: string | null;
  /** The inbox of ours that sent or received it. */
  eaccount: string;
  subject: string;
  from: string;
  to: string;
  body: string;
  /** Only a part of the body came with the list. */
  partial: boolean;
  preview: string;
  /** When it was written, says the mail itself. */
  timestamp: string;
  /** When it reached Instantly. Lists are sorted and filtered by this. */
  arrived: string;
  inbound: boolean;
  scheduled: boolean;
  unread: boolean;
  autoReply: boolean;
}

export interface CampaignAnalytics {
  campaignId: string;
  leads: number;
  contacted: number;
  sent: number;
  opens: number;
  replies: number;
  bounced: number;
  unsubscribed: number;
}

export interface InstantlyLead {
  id: string;
  email: string | null;
  name: string | null;
  companyName: string | null;
  status: number | null;
  interestStatus: number | null;
  openCount: number;
  replyCount: number;
  lastContact: string | null;
}

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

const sleep = (seconds: number) => new Promise((done) => setTimeout(done, seconds * timing.second));
let nextMail = 0;

async function request(path: string, { method = "GET", body, pace = "page" }: { method?: string; body?: unknown; pace?: Pace } = {}): Promise<unknown> {
  const key = coreEnv().INSTANTLY_API_KEY;
  if (!key) throw new InstantlyError("Instantly is not connected: the INSTANTLY_API_KEY secret is missing.");
  const sending = path === "/emails/reply";
  for (let attempt = 1; ; attempt++) {
    if (pace === "job" && path.startsWith("/emails")) {
      const wait = nextMail - Date.now();
      nextMail = Math.max(Date.now(), nextMail) + PAUSE_S * timing.second;
      if (wait > 0) await new Promise((done) => setTimeout(done, wait));
    }
    let response: Response;
    let answer: string;
    try {
      response = await fetch(BASE_URL + path, {
        method,
        headers: { Authorization: `Bearer ${key}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
      });
      answer = await response.text();
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      // A send that was cut off may have gone out. Everything else can be asked again.
      if (sending) throw new InstantlyError(`Instantly did not answer: ${why}`, null, null);
      if (attempt < 3) { await sleep(2 * attempt); continue; }
      throw new InstantlyError(`Instantly did not answer: ${why}`);
    }
    let data: unknown = null;
    try { data = answer ? JSON.parse(answer) : {}; } catch { /* reported below */ }
    if (response.ok) {
      if (data === null) throw new InstantlyError(`Instantly answered ${path.split("?")[0]} with something that is not JSON.`, response.status, sending ? null : false);
      return data;
    }
    const { status } = response;
    if (status === 429) {
      const seconds = Math.min(Math.max(Number(response.headers.get("retry-after")) || 15, 1), 3600);
      if (attempt <= 3 && seconds <= (pace === "job" ? 65 : 8)) { await sleep(seconds); continue; }
      throw new InstantlyError(`Instantly allows 20 mail requests a minute. Try again in ${seconds} seconds.`, status);
    }
    if (status >= 500 && !sending && attempt < 3) { await sleep(2 * attempt); continue; }
    if (status === 401 || status === 403) throw new InstantlyError(`Instantly refused the key (${status}). Check INSTANTLY_API_KEY and its scopes.`, status);
    const said = isFields(data) ? text(data.display_message) || text(data.message) || text(data.error) : "";
    const unknown = sending && (status >= 500 || (isFields(data) && (data.send_outcome_unknown === true || data.code === "send_outcome_unknown")));
    throw new InstantlyError(`Instantly answered ${status} to ${method} ${path.split("?")[0]}: ${said || answer.slice(0, 300)}`, status, unknown ? null : false);
  }
}

function page(value: unknown): { items: Fields[]; next: string | null } {
  if (!isFields(value) || !Array.isArray(value.items)) throw new InstantlyError("Instantly's answer has no list of items.");
  return { items: value.items.filter(isFields), next: text(value.next_starting_after) || null };
}

// ---- campaigns ----

export async function listCampaigns(): Promise<{ campaigns: InstantlyCampaign[]; complete: boolean }> {
  const campaigns: InstantlyCampaign[] = [];
  let after: string | null = null;
  for (let n = 0; n < 50; n++) {
    const { items, next } = page(await request(`/campaigns?${new URLSearchParams({ limit: "100", ...(after && { starting_after: after }) })}`));
    for (const c of items) if (text(c.id)) campaigns.push({ id: text(c.id), name: text(c.name) || "(untitled campaign)", status: number(c.status) });
    if (!next || !items.length) return { campaigns, complete: true };
    after = next;
  }
  return { campaigns, complete: false };
}

/** One call for every campaign. A campaign without numbers has no row. */
export async function getCampaignAnalytics(): Promise<CampaignAnalytics[]> {
  const rows = await request("/campaigns/analytics");
  if (!Array.isArray(rows)) throw new InstantlyError("Instantly's analytics answer is not a list.");
  return rows.filter(isFields).filter((r) => text(r.campaign_id)).map((r) => ({
    campaignId: text(r.campaign_id),
    leads: number(r.leads_count) ?? 0,
    contacted: number(r.contacted_count) ?? 0,
    sent: number(r.emails_sent_count) ?? 0,
    opens: number(r.open_count_unique) ?? 0,
    replies: number(r.reply_count_unique) ?? 0,
    bounced: number(r.bounced_count) ?? 0,
    unsubscribed: number(r.unsubscribed_count) ?? 0,
  }));
}

// ---- mail ----

const LIST_FIELDS = "id,thread_id,campaign_id,lead,eaccount,subject,from_address_email,to_address_email_list,timestamp_email,timestamp_created,ue_type,is_unread,is_auto_reply,content_preview";

function readEmail(r: Fields): InstantlyEmail | null {
  const id = text(r.id);
  if (!id) return null;
  const body = isFields(r.body) ? r.body : {};
  return {
    id,
    threadId: text(r.thread_id) || id,
    campaignId: text(r.campaign_id) || null,
    lead: text(r.lead) || null,
    eaccount: text(r.eaccount),
    subject: text(r.subject),
    from: text(r.from_address_email) || text(r.eaccount),
    to: text(r.to_address_email_list),
    body: text(body.text) || stripHtml(typeof body.html === "string" ? body.html : ""),
    partial: Boolean(text(r.body_fallback_reason)),
    preview: text(r.content_preview),
    timestamp: text(r.timestamp_email) || text(r.timestamp_created),
    arrived: text(r.timestamp_created) || text(r.timestamp_email),
    // 1 sent from the campaign, 2 received, 3 sent by hand or over the API, 4 scheduled
    inbound: r.ue_type === 2,
    scheduled: r.ue_type === 4,
    unread: r.is_unread === 1 || r.is_unread === true,
    autoReply: r.is_auto_reply === 1 || r.is_auto_reply === true,
  };
}
const emails = (items: Fields[]): InstantlyEmail[] => items.map(readEmail).filter((e): e is InstantlyEmail => e !== null);

/** Unread mail that reached Instantly after `since`, oldest first, without bodies. */
export async function listUnreadReplies(campaignId: string, since: Date): Promise<InstantlyEmail[]> {
  const found: InstantlyEmail[] = [];
  let after: string | null = null;
  for (let n = 0; n < 3; n++) {
    const query = new URLSearchParams({
      limit: "100", campaign_id: campaignId, email_type: "received", is_unread: "true", min_timestamp_created: since.toISOString(), sort_order: "asc", fields: LIST_FIELDS,
      ...(after && { starting_after: after }),
    });
    const { items, next } = page(await request(`/emails?${query}`, { pace: "job" }));
    found.push(...emails(items).filter((e) => e.inbound));
    if (!next || !items.length) break;
    after = next;
  }
  return found;
}

/** What leads wrote in a campaign, newest first, without bodies. */
export async function listReceived(campaignId: string, after?: string): Promise<{ emails: InstantlyEmail[]; next: string | null }> {
  const query = new URLSearchParams({ limit: "100", campaign_id: campaignId, email_type: "received", sort_order: "desc", fields: LIST_FIELDS, ...(after && { starting_after: after }) });
  const { items, next } = page(await request(`/emails?${query}`));
  return { emails: emails(items), next: items.length ? next : null };
}

/** A whole thread, oldest first, without mail that is only planned. The newest message has its full body. */
export async function getThread(threadId: string, pace: Pace): Promise<InstantlyEmail[]> {
  const query = new URLSearchParams({ limit: "100", search: `thread:${threadId}`, sort_order: "desc" });
  const { items } = page(await request(`/emails?${query}`, { pace }));
  const thread = emails(items).filter((e) => e.threadId === threadId && !e.scheduled).sort((a, b) => a.arrived.localeCompare(b.arrived));
  const newest = thread.at(-1);
  if (newest?.partial) {
    const whole = await request(`/emails/${encodeURIComponent(newest.id)}`, { pace });
    const email = isFields(whole) ? readEmail(whole) : null;
    if (email?.body && !email.partial) thread[thread.length - 1] = email;
  }
  return thread;
}

/** Sends a reply from the inbox that received the message. Never tried twice: see InstantlyError.sent. */
export async function sendReply(input: { to: InstantlyEmail; subject: string; text: string; html: string }): Promise<void> {
  await request("/emails/reply", { method: "POST", body: { reply_to_uuid: input.to.id, eaccount: input.to.eaccount, subject: input.subject, body: { text: input.text, html: input.html } } });
}

// ---- leads ----

export async function listCampaignLeads(campaignId: string, options: { after?: string; search?: string } = {}): Promise<{ leads: InstantlyLead[]; next: string | null }> {
  const { items, next } = page(await request("/leads/list", {
    method: "POST",
    body: { campaign: campaignId, limit: 100, ...(options.after && { starting_after: options.after }), ...(options.search && { search: options.search }) },
  }));
  const leads = items.filter((r) => text(r.id)).map((r) => ({
    id: text(r.id),
    email: text(r.email) || null,
    name: [text(r.first_name), text(r.last_name)].filter(Boolean).join(" ") || null,
    companyName: text(r.company_name) || null,
    status: number(r.status),
    interestStatus: number(r.lt_interest_status),
    openCount: number(r.email_open_count) ?? 0,
    replyCount: number(r.email_reply_count) ?? 0,
    lastContact: text(r.timestamp_last_contact) || null,
  }));
  return { leads, next: items.length ? next : null };
}
