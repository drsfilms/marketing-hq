import type { ColumnType, Generated, RawBuilder } from "kysely";
import type { RunEvent } from "../google-ads/runs";
import type { Plan } from "../google-ads/changes";

type Json<T> = ColumnType<T, RawBuilder<unknown> | undefined, RawBuilder<unknown>>;
type Times = { created_at: Generated<Date>; updated_at: Generated<Date> };
type Report = { source: string; report: string };
type Item = Report & { key: string; data: Json<unknown> };

export interface Database {
  google_ads_settings: { id: number; data: Json<unknown>; updated_at: Generated<Date> };
  google_ads_memory: { client_key: string; key: string; value: string; updated_at: Generated<Date> };
  sync_state: Report & { last_success: Date | null; last_error: string | null; newest_day: string | null; through_day: string | null };
  google_ads_state: Item & { watched: Json<unknown> };
  google_ads_daily: Item & { day: string };
  google_ads_history: Report & { key: string; before_value: Json<unknown>; after_value: Json<unknown>; changed_at: Generated<Date> };
  google_ads_runs: Times & {
    id: Generated<number>; kind: string; status: Generated<string>; events: Json<RunEvent[]>;
    result: Json<unknown>; error: string | null; usd: Generated<number>;
  };
  google_ads_actions: Times & {
    approved_by: string | null; refused_by: string | null; undo_by: string | null; checked_by: string | null;
    seeded_by: string | null; sent_at: Date | null; applied_at: Date | null;
    id: Generated<number>; run_id: number; sending_run: number | null; source: string; tool: string; input: Json<Record<string, unknown>>;
    status: string; plan: Json<Plan | null>; result: Json<Record<string, unknown> | null>; undo_of: number | null;
  };
}
