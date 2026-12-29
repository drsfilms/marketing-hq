import type { ColumnType, Generated, RawBuilder } from "kysely";
import type { RunEvent } from "./runs";

// Row types of migrations/0001_outbound.ts.

export interface OutboundCampaignsTable {
  id: Generated<number>;
  instantly_id: string;
  name: string;
  instantly_status: number | null;
  /** off | draft | send. New rows are off. */
  reply_mode: ColumnType<string, string | undefined, string>;
  playbook: ColumnType<string, string | undefined, string>;
  /** Mail that reached Instantly before this is not looked at. It moves forward as mail is dealt with. */
  inbox_since: Date | null;
  last_checked_at: Date | null;
  /** Why the last check of this campaign failed. */
  last_error: string | null;
  /** Deleted in Instantly. */
  gone: ColumnType<boolean, boolean | undefined, boolean>;
  last_synced_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface OutboundThreadsTable {
  thread_id: string;
  instantly_campaign_id: string;
  lead_email: string | null;
  /** open: the agent answers. escalated: it asks for a person. person: a person has it. declined | closed: it is over. */
  status: ColumnType<string, string | undefined, string>;
  /** Replies the agent has sent. */
  reply_count: ColumnType<number, number | undefined, number>;
  created_at: Generated<Date>;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

export interface OutboundActivityTable {
  /** The Instantly id of the message that is answered, `manual-draft:<thread>` or `manual-send:<uuid>`. */
  email_id: string;
  thread_id: string;
  instantly_campaign_id: string;
  lead_email: string | null;
  /**
   * claimed: being worked on. draft: written, not sent. sending: handed to Instantly. sent. unknown: Instantly does not say
   * whether it went out. escalated. ignored. failed. skipped. settled: a person has dealt with it.
   */
  outcome: string;
  /** How often the agent has tried. A failure is tried three times. */
  attempts: ColumnType<number, number | undefined, number>;
  subject: string | null;
  inbound_body: string | null;
  reply_subject: string | null;
  reply_body: string | null;
  note: string | null;
  created_at: Generated<Date>;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

export interface OutboundRunsTable {
  id: Generated<number>;
  /** check | test */
  kind: string;
  label: string;
  /** running | done | error */
  status: ColumnType<string, string | undefined, string>;
  events: ColumnType<RunEvent[], RawBuilder<unknown> | undefined, RawBuilder<unknown>>;
  result: ColumnType<unknown, RawBuilder<unknown> | undefined, RawBuilder<unknown>>;
  usd: ColumnType<number, number | undefined, number>;
  error: string | null;
  created_at: Generated<Date>;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}
