import type { ColumnType, Generated, RawBuilder } from "kysely";

// Row types of the tables in ../migrations/0001_seo.ts.

export interface SeoKeywordsTable {
  id: Generated<number>;
  keyword: string;
  slug: string;
  // pending | generating | generated | draft | published | failed. DB-defaulted on insert ('pending').
  status: ColumnType<string, string | undefined, string>;
  priority: number | null;
  /** Times the writing failed since it last worked. The daily job gives up after a few; a person can always start it. */
  attempts: Generated<number>;
  last_error: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SeoArticlesTable {
  id: Generated<number>;
  keyword_id: number | null;
  slug: string;
  title: string | null;
  meta_description: string | null;
  excerpt: string | null;
  markdown: string | null;
  /** The body before the first rewrite: captured the first time a refresh overwrites markdown. */
  pre_refresh_markdown: string | null;
  cms: string | null;
  cms_post_id: string | null;
  /** The body as the CMS gave it back after this app's last write, so an edit made there is noticed. */
  cms_body_hash: string | null;
  public_url: string | null;
  // generated (only here) | draft (in the CMS, not live) | published. DB-defaulted on insert.
  status: ColumnType<string, string | undefined, string>;
  published_at: Date | null;
  last_error: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SeoPlaybooksTable {
  stage: string;
  content: string;
  updated_at: Generated<Date>;
}

export interface SeoArticleAuditsTable {
  slug: string;
  title: string | null;
  dupe_of: string | null;
  word_count: number;
  impressions_28d: number | null;
  clicks_28d: number | null;
  ctr_28d: number | null;
  avg_position_28d: number | null;
  decision: string;
  decision_reason: string;
  gap_trace: ColumnType<
    Record<string, unknown>,
    RawBuilder<unknown>,
    RawBuilder<unknown>
  >;
  audited_at: Date;
  refreshed_at: Date | null;
}

type Json<T> = ColumnType<T, RawBuilder<unknown> | undefined, RawBuilder<unknown>>;

export interface SeoSettingsTable {
  id: number;
  data: Json<unknown>;
  updated_at: Generated<Date>;
}

export interface SeoRunsTable {
  id: Generated<number>;
  /** article | test | refresh */
  kind: string;
  label: string;
  keyword_id: number | null;
  // running | done | error
  status: ColumnType<string, string | undefined, string>;
  events: Json<{ stage: string; detail: string }[]>;
  result: Json<unknown>;
  usd: Generated<number>;
  error: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}
