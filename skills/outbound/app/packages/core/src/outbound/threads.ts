import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { getDb } from "../db/index";
import { replySubject, textToHtml } from "./agent";
import { NEEDS_YOU, requireCampaign } from "./campaigns";
import { getThread, InstantlyError, listReceived, sendReply, type InstantlyEmail } from "./instantly";
import { messageOf } from "./runs";

// What a person sees and does in the inbox of a campaign.

const MAX_BODY = 8000;

export interface ThreadRow {
  threadId: string;
  lead: string;
  subject: string;
  preview: string;
  timestamp: string | null;
  unread: boolean;
  /** draft | escalated | failed | unknown, or null when nobody has to do anything. */
  needs: string | null;
}

/** An answer that nobody has sent makes room for the next one. */
export async function dropDrafts(threadId: string): Promise<void> {
  await getDb().updateTable("outbound_activity").set({ outcome: "settled", updated_at: new Date() }).where("thread_id", "=", threadId).where("outcome", "=", "draft").execute();
}

/** Nothing in this thread waits for a person any more. */
async function settle(threadId: string): Promise<void> {
  const db = getDb();
  await db.deleteFrom("outbound_activity").where("email_id", "=", `manual-draft:${threadId}`).execute();
  await db.updateTable("outbound_activity").set({ outcome: "settled", updated_at: new Date() }).where("thread_id", "=", threadId).where("outcome", "in", NEEDS_YOU).execute();
}

/** Threads with a message from a lead, newest first. Those that wait for a person are on top, however old they are. */
export async function listThreads(campaignId: string, after?: string): Promise<{ threads: ThreadRow[]; next: string | null }> {
  await requireCampaign(campaignId);
  const [waiting, { emails, next }] = await Promise.all([
    getDb().selectFrom("outbound_activity").distinctOn("thread_id").select(["thread_id", "lead_email", "outcome", "subject", "inbound_body", "note", "updated_at"])
      .where("instantly_campaign_id", "=", campaignId).where("outcome", "in", NEEDS_YOU).orderBy("thread_id").orderBy("updated_at", "desc").execute(),
    listReceived(campaignId, after),
  ]);
  const needs = new Map(waiting.map((w) => [w.thread_id, w]));
  const threads = new Map<string, ThreadRow>();
  for (const e of emails) {
    const known = threads.get(e.threadId);
    if (known) { known.unread ||= e.unread; continue; }
    threads.set(e.threadId, { threadId: e.threadId, lead: e.lead || e.from || "Unknown", subject: e.subject || "(no subject)", preview: e.preview, timestamp: e.arrived || null, unread: e.unread, needs: needs.get(e.threadId)?.outcome ?? null });
  }
  const top: ThreadRow[] = after ? [] : waiting.sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime()).map((w) => threads.get(w.thread_id) ?? {
    threadId: w.thread_id, lead: w.lead_email || "Unknown", subject: w.subject || "(no subject)", preview: (w.inbound_body ?? w.note ?? "").replace(/\s+/g, " ").slice(0, 200), timestamp: null, unread: false, needs: w.outcome,
  });
  return { threads: [...top, ...[...threads.values()].filter((t) => !t.needs)], next };
}

export async function readThread(campaignId: string, threadId: string) {
  await requireCampaign(campaignId);
  const db = getDb();
  const [messages, activity, row] = await Promise.all([
    getThread(threadId, "page"),
    db.selectFrom("outbound_activity").select(["email_id as id", "outcome", "reply_body as body", "note", "updated_at as at"]).where("thread_id", "=", threadId).orderBy("updated_at").execute(),
    db.selectFrom("outbound_threads").select(["status", "reply_count"]).where("thread_id", "=", threadId).executeTakeFirst(),
  ]);
  if (!messages.some((m) => m.campaignId === campaignId)) throw new Error("This thread is not in this campaign.");
  return {
    messages: messages.map(({ id, inbound, from, to, eaccount, subject, body, preview, partial, timestamp }) => ({ id, inbound, from, to, eaccount, subject, body: body || preview, partial, timestamp })),
    // What the agent did, and what a person wrote here. Answers that went out are in the messages.
    activity: activity.map((a) => ({ ...a, by: a.id.startsWith("manual-") ? "person" : "agent" })),
    status: row?.status ?? "open",
    replies: row?.reply_count ?? 0,
    draft: activity.filter((a) => a.outcome === "draft").at(-1)?.body ?? "",
  };
}

/** open: the agent may answer again. person: somebody takes it over, and what waited is settled. */
export async function setThreadStatus(campaignId: string, threadId: string, status: unknown): Promise<{ status: string }> {
  if (status !== "open" && status !== "person") throw new Error("status must be open or person.");
  await requireCampaign(campaignId);
  await getDb().insertInto("outbound_threads").values({ thread_id: threadId, instantly_campaign_id: campaignId, lead_email: null, status })
    .onConflict((oc) => oc.column("thread_id").doUpdateSet({ status, updated_at: new Date(), ...(status === "open" && { reply_count: 0 }) }).where("outbound_threads.instantly_campaign_id", "=", campaignId)).execute();
  if (status === "person") await settle(threadId);
  return { status };
}

/** A person's own words: kept here as a draft, or sent from the inbox that the lead wrote to. */
export async function writeReply(campaignId: string, threadId: string, input: { body: unknown; send: boolean }): Promise<{ outcome: "draft" | "sent" }> {
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (!body) throw new Error("Write a message first.");
  if (body.length > MAX_BODY) throw new Error(`Keep the message under ${MAX_BODY.toLocaleString("en-US")} characters.`);
  await requireCampaign(campaignId);
  const db = getDb();
  const thread = (await getThread(threadId, "page")).filter((e) => e.campaignId === campaignId || !e.inbound);
  const inbound: InstantlyEmail | undefined = thread.filter((e) => e.inbound).at(-1);
  if (!inbound) throw new Error("There is no message from the lead in this thread, so there is nothing to answer.");
  const row = { thread_id: threadId, instantly_campaign_id: campaignId, lead_email: inbound.lead ?? inbound.from, subject: inbound.subject, reply_subject: replySubject(inbound.subject), reply_body: body };

  if (!input.send) {
    await dropDrafts(threadId);
    await db.insertInto("outbound_activity").values({ ...row, email_id: `manual-draft:${threadId}`, outcome: "draft" })
      .onConflict((oc) => oc.column("email_id").doUpdateSet({ ...row, outcome: "draft", updated_at: new Date() })).execute();
    return { outcome: "draft" };
  }

  if (!inbound.eaccount) throw new Error("Instantly does not say which inbox received this thread. Answer it in Instantly.");
  const id = `manual-send:${randomUUID()}`;
  // One statement, so two clicks do not send the same text twice.
  const { numAffectedRows } = await sql`
    insert into outbound_activity (email_id, thread_id, instantly_campaign_id, lead_email, subject, reply_subject, reply_body, outcome)
    select ${id}, ${threadId}, ${campaignId}, ${row.lead_email}, ${row.subject}, ${row.reply_subject}, ${body}, 'sending'
    where not exists (select 1 from outbound_activity where thread_id = ${threadId} and outcome = 'sending')
      and not exists (select 1 from outbound_activity where thread_id = ${threadId} and reply_body = ${body} and outcome in ('sent', 'unknown') and updated_at > now() - interval '1 day')`.execute(db);
  if (!numAffectedRows) throw new Error("This was sent already, or it is being sent. Look at the thread again.");
  try {
    await sendReply({ to: inbound, subject: row.reply_subject, text: body, html: textToHtml(body) });
  } catch (error) {
    const unknown = error instanceof InstantlyError && error.sent === null;
    const note = `${messageOf(error)}${unknown ? ` It may have been sent. Look in the Sent folder of ${inbound.eaccount} before you send it again.` : ""}`;
    if (unknown) await db.updateTable("outbound_activity").set({ outcome: "unknown", note, updated_at: new Date() }).where("email_id", "=", id).execute();
    else await db.deleteFrom("outbound_activity").where("email_id", "=", id).execute();
    throw new Error(note);
  }
  await settle(threadId);
  await db.updateTable("outbound_activity").set({ outcome: "sent", updated_at: new Date() }).where("email_id", "=", id).execute();
  // The agent asked for a person, and the person has answered: it stays theirs until they give it back.
  await db.updateTable("outbound_threads").set({ status: "person", updated_at: new Date() }).where("thread_id", "=", threadId).where("status", "=", "escalated").execute();
  return { outcome: "sent" };
}
