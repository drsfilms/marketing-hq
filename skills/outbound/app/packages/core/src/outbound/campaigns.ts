import { sql } from "kysely";
import { getDb } from "../db/index";
import { listCampaigns } from "./instantly";
import { isReplyMode, playbookReady, PLAYBOOK_INCOMPLETE_MARKER, STARTER_PLAYBOOK, type ReplyMode } from "./playbook";

/** A campaign that is switched on answers mail from this far back, not everything that was ever written. */
export const LOOKBACK_HOURS = 48;

export interface Campaign {
  id: string;
  name: string;
  status: number | null;
  mode: ReplyMode;
  playbook: string;
  since: Date | null;
  lastCheckedAt: Date | null;
  lastError: string | null;
}

/** Outcomes that wait for a person. */
export const NEEDS_YOU = ["draft", "escalated", "failed", "unknown"] as const;

const columns = ["instantly_id as id", "name", "instantly_status as status", "reply_mode as mode", "playbook", "inbox_since as since", "last_checked_at as lastCheckedAt", "last_error as lastError"] as const;
const campaigns = () => getDb().selectFrom("outbound_campaigns").select(columns).where("gone", "=", false);
const known = <T extends { mode: string }>(row: T) => ({ ...row, mode: isReplyMode(row.mode) ? row.mode : ("off" as const) });

export async function loadCampaigns(): Promise<Campaign[]> {
  return (await campaigns().orderBy("name").execute()).map(known);
}

export async function getCampaign(id: string): Promise<Campaign | null> {
  const row = await campaigns().where("instantly_id", "=", id).executeTakeFirst();
  return row ? known(row) : null;
}

export async function requireCampaign(id: string): Promise<Campaign> {
  const campaign = await getCampaign(id);
  if (!campaign) throw new Error("This campaign is not in the list. Sync from Instantly first.");
  return campaign;
}

/** How many threads wait for a person, by campaign. */
export async function countNeedsYou(): Promise<Map<string, number>> {
  const rows = await getDb().selectFrom("outbound_activity").select(["instantly_campaign_id as id", sql<number>`count(distinct thread_id)::int`.as("n")])
    .where("outcome", "in", NEEDS_YOU).groupBy("instantly_campaign_id").execute();
  return new Map(rows.map((r) => [r.id, r.n]));
}

/** Pulls the campaigns from Instantly. New ones are off and have the starter playbook. A sync never changes a playbook or a mode. */
export async function syncCampaigns(): Promise<{ synced: number; added: number; gone: number }> {
  const { campaigns: remote, complete } = await listCampaigns();
  const db = getDb();
  const before = new Set((await db.selectFrom("outbound_campaigns").select("instantly_id").where("gone", "=", false).execute()).map((r) => r.instantly_id));
  const now = new Date();
  for (const c of remote) {
    await db.insertInto("outbound_campaigns")
      .values({ instantly_id: c.id, name: c.name, instantly_status: c.status, playbook: STARTER_PLAYBOOK, last_synced_at: now })
      .onConflict((oc) => oc.column("instantly_id").doUpdateSet({ name: c.name, instantly_status: c.status, gone: false, last_synced_at: now, updated_at: now }))
      .execute();
  }
  const ids = new Set(remote.map((c) => c.id));
  const gone = complete ? [...before].filter((id) => !ids.has(id)) : [];
  // Its playbook stays, but one that comes back does not start sending by itself.
  if (gone.length) await db.updateTable("outbound_campaigns").set({ gone: true, reply_mode: "off", updated_at: now }).where("instantly_id", "in", gone).execute();
  return { synced: remote.length, added: remote.filter((c) => !before.has(c.id)).length, gone: gone.length };
}

export async function saveCampaign(id: string, patch: { playbook?: unknown; mode?: unknown }): Promise<Campaign> {
  const campaign = await requireCampaign(id);
  const set: { playbook?: string; reply_mode?: ReplyMode; inbox_since?: Date } = {};
  if (patch.playbook !== undefined) {
    if (typeof patch.playbook !== "string" || patch.playbook.length > 60_000) throw new Error("The playbook must be text of at most 60,000 characters.");
    set.playbook = patch.playbook;
  }
  if (patch.mode !== undefined) {
    if (typeof patch.mode !== "string" || !isReplyMode(patch.mode)) throw new Error("mode must be off, draft or send.");
    if (patch.mode !== "off" && !playbookReady(set.playbook ?? campaign.playbook)) throw new Error(`Finish the playbook first and delete the line "${PLAYBOOK_INCOMPLETE_MARKER}".`);
    set.reply_mode = patch.mode;
    const earliest = new Date(Date.now() - LOOKBACK_HOURS * 3_600_000);
    if (patch.mode !== "off" && campaign.mode === "off" && (!campaign.since || campaign.since < earliest)) set.inbox_since = earliest;
  }
  if (!Object.keys(set).length) throw new Error("Send playbook, mode, or both.");
  await getDb().updateTable("outbound_campaigns").set({ ...set, updated_at: new Date() }).where("instantly_id", "=", id).execute();
  return requireCampaign(id);
}
