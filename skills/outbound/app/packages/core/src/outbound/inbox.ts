import { sql } from "kysely";
import { coreEnv } from "../config";
import { getDb } from "../db/index";
import { decide, replySubject, textToHtml, type ThreadMessage } from "./agent";
import { getCampaign, loadCampaigns, LOOKBACK_HOURS, type Campaign } from "./campaigns";
import { getThread, InstantlyError, listUnreadReplies, sendReply, type InstantlyEmail } from "./instantly";
import { jobDisposition } from "./playbook";
import { dropDrafts } from "./threads";
import { left, messageOf, withRun, type Run } from "./runs";

// Looks for unread replies in the campaigns that are on, and answers each thread once: the newest message, with the older
// unread ones of the thread counted as answered with it.
//
// Nothing goes out twice. A message is claimed in outbound_activity before the model is asked and marked `sending` before it
// is handed to Instantly. A check that was cut off leaves the row behind: `claimed` is started again, `sending` is shown to
// a person as `unknown` and never sent again.

const THREADS_PER_CAMPAIGN = 10;
const REPLIES_PER_THREAD = 20;
const TRIES = 3;
/** What one answer may cost at worst: two tries with a long thread. */
const ANSWER_LIMIT_USD = 0.2;
/** The job is stopped after 10 minutes. What is left waits for the next check. */
const STOP_AFTER_MS = 8 * 60_000;
const OVERLAP_MS = 10 * 60_000;

export interface CheckResult {
  handled: number;
  sent: number;
  drafts: number;
  escalated: number;
  failed: number;
  /** Campaigns that Instantly did not answer for. */
  problems: string[];
  note: string | null;
}

const toMessage = (e: InstantlyEmail): ThreadMessage => ({ direction: e.inbound ? "inbound" : "outbound", from: e.from, subject: e.subject, body: e.body, timestamp: e.timestamp });

type Outcome = { outcome: string; note?: string | null; body?: string | null; subject?: string | null };

async function finish(emailId: string, { outcome, note = null, body = null, subject = null }: Outcome): Promise<void> {
  await getDb().updateTable("outbound_activity").set({ outcome, note, reply_body: body, reply_subject: subject, updated_at: new Date() }).where("email_id", "=", emailId).execute();
}

/** Takes a message, or one that failed before. False: it has been dealt with. */
async function claim(email: InstantlyEmail, campaign: Campaign, { outcome, note = null }: Outcome): Promise<boolean> {
  const row = await getDb().insertInto("outbound_activity")
    .values({ email_id: email.id, thread_id: email.threadId, instantly_campaign_id: campaign.id, lead_email: email.lead ?? email.from, outcome, subject: email.subject, inbound_body: email.body || email.preview || null, note })
    .onConflict((oc) => oc.column("email_id").doUpdateSet({ outcome, note, attempts: sql`outbound_activity.attempts + 1`, inbound_body: email.body || email.preview || null, updated_at: new Date() })
      .where("outbound_activity.outcome", "=", "failed").where("outbound_activity.attempts", "<", TRIES))
    .returning("email_id").executeTakeFirst();
  return row !== undefined;
}

/** Another message of the thread was the one that got the answer. Not when the answer failed: then it stays open. */
async function answeredToo(email: InstantlyEmail, listed: InstantlyEmail, campaign: Campaign): Promise<void> {
  if (email.id !== listed.id) await claim(email, campaign, { outcome: "skipped", note: "Answered together with an older message." });
}

async function setThread(threadId: string, set: { status?: string; sent?: boolean }): Promise<void> {
  await getDb().updateTable("outbound_threads")
    .set({ ...(set.status && { status: set.status }), ...(set.sent && { reply_count: sql`reply_count + 1` }), updated_at: new Date() })
    .where("thread_id", "=", threadId).execute();
}

async function openThread(email: InstantlyEmail, campaign: Campaign): Promise<{ status: string; reply_count: number }> {
  const db = getDb();
  await db.insertInto("outbound_threads").values({ thread_id: email.threadId, instantly_campaign_id: campaign.id, lead_email: email.lead ?? email.from }).onConflict((oc) => oc.column("thread_id").doNothing()).execute();
  return db.selectFrom("outbound_threads").select(["status", "reply_count"]).where("thread_id", "=", email.threadId).executeTakeFirstOrThrow();
}

const QUIET: Record<string, string> = {
  escalated: "This thread waits for a person, so the agent stays quiet.",
  person: "A person has this thread, so the agent stays quiet.",
  declined: "They said no before, so the agent stays quiet.",
};

async function answerThread(listed: InstantlyEmail, campaign: Campaign, run: Run, result: CheckResult): Promise<void> {
  const who = listed.lead ?? listed.from;
  const skip = (note: string, outcome = "skipped") => claim(listed, campaign, { outcome, note });
  const state = await openThread(listed, campaign);
  if (QUIET[state.status]) return void (await skip(QUIET[state.status]));
  if (listed.autoReply) return void (await skip("An automatic reply.", "ignored"));
  if (state.reply_count >= REPLIES_PER_THREAD) {
    await setThread(listed.threadId, { status: "escalated" });
    result.escalated++;
    return void (await skip(`The agent has answered ${REPLIES_PER_THREAD} times in this thread. A person should look at it.`, "escalated"));
  }

  if (!(await claim(listed, campaign, { outcome: "claimed" }))) return;
  try {
    const thread = await getThread(listed.threadId, "job");
    const newest = thread.at(-1);
    if (!newest) throw new Error("Instantly did not return this thread.");
    if (!newest.inbound) return await finish(listed.id, { outcome: "skipped", note: "The newest message in the thread is ours." });
    const email = newest;

    const decision = await decide({ playbook: campaign.playbook, thread: thread.map(toMessage), leadEmail: who, budget: run.budget });
    if (decision.action === "ignore") {
      await answeredToo(email, listed, campaign);
      await finish(listed.id, { outcome: "ignored", note: decision.reasoning });
      return await run.emit(who, "Left alone: it needs no answer.");
    }
    if (decision.action === "escalate" || !decision.reply_body) {
      const note = decision.escalation_reason || decision.reasoning;
      await answeredToo(email, listed, campaign);
      await dropDrafts(listed.threadId);
      await setThread(listed.threadId, { status: "escalated" });
      await finish(listed.id, { outcome: "escalated", note });
      result.escalated++;
      return await run.emit(who, `For a person: ${note}`);
    }

    const answer = { subject: replySubject(email.subject), body: decision.reply_body.trim() };
    // The model takes a while. A person may have answered the thread, taken it, or switched the campaign off.
    if (campaign.mode === "send" && (await getThread(listed.threadId, "job")).at(-1)?.id !== email.id) {
      return await finish(listed.id, { outcome: "skipped", note: "There was a newer message before the answer went out. Nothing was sent." });
    }
    const now = await getCampaign(campaign.id);
    const { status } = await openThread(listed, campaign);
    if (!now || now.mode === "off" || QUIET[status]) return await finish(listed.id, { outcome: "skipped", note: "Switched off while the answer was being written. Nothing was sent." });
    if (campaign.mode === "draft" || now.mode === "draft") {
      await answeredToo(email, listed, campaign);
      await dropDrafts(listed.threadId);
      await finish(listed.id, { outcome: "draft", ...answer, note: decision.summary_for_owner });
      result.drafts++;
      return await run.emit(who, "A draft is ready.");
    }

    await answeredToo(email, listed, campaign);
    await dropDrafts(listed.threadId);
    await finish(listed.id, { outcome: "sending", ...answer });
    try {
      await sendReply({ to: email, subject: answer.subject, text: answer.body, html: textToHtml(answer.body) });
    } catch (error) {
      if (!(error instanceof InstantlyError) || error.sent === false) throw error;
      await setThread(listed.threadId, { status: "escalated" });
      await finish(listed.id, { outcome: "unknown", ...answer, note: `${messageOf(error)} It may have been sent. Look in the Sent folder of ${email.eaccount} before you answer.` });
      result.failed++;
      return await run.emit(who, "Instantly does not say whether the answer went out.");
    }
    await setThread(listed.threadId, { sent: true, status: decision.deal_status === "declined" ? "declined" : decision.deal_status === "agreed" ? "closed" : undefined });
    await finish(listed.id, { outcome: "sent", ...answer, note: decision.summary_for_owner });
    result.sent++;
    await run.emit(who, `Sent.${decision.summary_for_owner ? ` ${decision.summary_for_owner}` : ""}`);
  } catch (error) {
    await finish(listed.id, { outcome: "failed", note: messageOf(error).slice(0, 2000) });
    result.failed++;
    await run.emit(who, `Failed: ${messageOf(error)}`);
  }
}

/** The newest unread message of each thread, oldest first, and the older ones that are answered with it. */
function byThread(emails: InstantlyEmail[]): { newest: InstantlyEmail; older: InstantlyEmail[] }[] {
  const threads = new Map<string, InstantlyEmail[]>();
  for (const e of emails) threads.set(e.threadId, [...(threads.get(e.threadId) ?? []), e]);
  return [...threads.values()].map((all) => ({ newest: all[all.length - 1], older: all.slice(0, -1) })).sort((a, b) => a.newest.arrived.localeCompare(b.newest.arrived));
}

async function open(emails: InstantlyEmail[]): Promise<InstantlyEmail[]> {
  if (!emails.length) return [];
  const rows = await getDb().selectFrom("outbound_activity").select(["email_id", "outcome", "attempts"]).where("email_id", "in", emails.map((e) => e.id)).execute();
  const done = new Set(rows.filter((r) => r.outcome !== "failed" || r.attempts >= TRIES).map((r) => r.email_id));
  return emails.filter((e) => !done.has(e.id));
}

async function checkCampaign(campaign: Campaign, run: Run, result: CheckResult, mayGoOn: () => boolean): Promise<void> {
  const since = campaign.since ?? new Date(Date.now() - LOOKBACK_HOURS * 3_600_000);
  const emails = await listUnreadReplies(campaign.id, since);
  const threads = byThread(await open(emails));
  if (threads.length) await run.emit(campaign.name, `${threads.length} ${threads.length === 1 ? "thread has" : "threads have"} a new reply.`);
  for (const { newest, older } of threads.slice(0, THREADS_PER_CAMPAIGN)) {
    if (!mayGoOn()) break;
    result.handled++;
    await answerThread(newest, campaign, run, result);
    for (const e of older) await claim(e, campaign, { outcome: "skipped", note: "Answered together with the newer message." });
  }
  // The next check starts where this one has nothing left, so old unread mail does not fill its list.
  const waiting = await open(emails);
  const mark = Date.parse(waiting[0]?.arrived ?? emails.at(-1)?.arrived ?? "") - OVERLAP_MS;
  await getDb().updateTable("outbound_campaigns").set({ inbox_since: mark > since.getTime() ? new Date(mark) : since, last_checked_at: new Date(), last_error: null }).where("instantly_id", "=", campaign.id).execute();
}

/** What a check that was cut off has left. There is only one check at a time, so these rows belong to nobody. */
async function pickUpLeftovers(): Promise<void> {
  const db = getDb();
  await db.updateTable("outbound_activity").set({ outcome: "failed", note: "The check was cut off. It is tried again.", updated_at: new Date() }).where("outcome", "=", "claimed").execute();
  await db.updateTable("outbound_activity").set({ outcome: "unknown", note: "The app was stopped while this was being sent. It may have gone out: look in Instantly before you answer.", updated_at: new Date() })
    .where("outcome", "=", "sending").where("email_id", "like", "manual-%").where("updated_at", "<", new Date(Date.now() - OVERLAP_MS)).execute();
  const lost = await db.updateTable("outbound_activity").set({ outcome: "unknown", note: "The app was stopped while this was being sent. It may have gone out: look in Instantly before you answer.", updated_at: new Date() })
    .where("outcome", "=", "sending").where("email_id", "not like", "manual-%").returning("thread_id").execute();
  if (lost.length) await db.updateTable("outbound_threads").set({ status: "escalated", updated_at: new Date() }).where("thread_id", "in", lost.map((r) => r.thread_id)).execute();
}

/** A check every ten minutes that found nothing is no news. The page still shows when a campaign was looked at last. */
async function forgetQuietChecks(): Promise<void> {
  await getDb().deleteFrom("outbound_runs").where("kind", "=", "check").where("status", "=", "done").where("usd", "=", 0)
    .where(sql<boolean>`(result->>'handled')::int = 0 and result->>'note' is null and result->'problems' = '[]'::jsonb`)
    .where("updated_at", "<", new Date(Date.now() - 3_600_000)).execute();
}

/** One look at every campaign that is on. Null when none is. */
export async function checkInbox(onStart?: (id: number) => void): Promise<CheckResult | null> {
  const live = (await loadCampaigns()).filter((c) => ["draft", "send"].includes(jobDisposition(c.mode, c.playbook)));
  if (!live.length) return null;
  const limitUsd = await left();
  const started = Date.now();
  return withRun({ kind: "check", label: live.length === 1 ? live[0].name : `${live.length} campaigns`, limitUsd, onStart }, async (run) => {
    const result: CheckResult = { handled: 0, sent: 0, drafts: 0, escalated: 0, failed: 0, problems: [], note: null };
    await pickUpLeftovers();
    await forgetQuietChecks();
    const mayGoOn = () => {
      if (!run.budget.fits(ANSWER_LIMIT_USD)) result.note = `The daily limit of $${coreEnv().DAILY_LIMIT_USD} is reached. The rest waits.`;
      else if (Date.now() - started > STOP_AFTER_MS) result.note = "The time for one check is over. The rest waits for the next one.";
      return result.note === null;
    };
    // The one that has waited longest comes first.
    live.sort((a, b) => (a.lastCheckedAt?.getTime() ?? 0) - (b.lastCheckedAt?.getTime() ?? 0));
    for (const campaign of live) {
      if (!mayGoOn()) break;
      try {
        await checkCampaign(campaign, run, result, mayGoOn);
      } catch (error) {
        result.problems.push(`${campaign.name}: ${messageOf(error)}`);
        await run.emit(campaign.name, messageOf(error));
        await getDb().updateTable("outbound_campaigns").set({ last_error: messageOf(error).slice(0, 2000), last_checked_at: new Date() }).where("instantly_id", "=", campaign.id).execute();
        if (error instanceof InstantlyError && (error.status === 401 || error.status === 403)) break;
      }
    }
    if (result.note) await run.emit("stopped", result.note);
    return result;
  });
}
