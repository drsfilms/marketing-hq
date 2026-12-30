import { type Kysely, sql } from "kysely";

// The whole schema in one file.
//
//   seo_settings        one row: who the articles are for, where they go, what runs by itself (seo/settings.ts)
//   seo_keywords        the queue that articles are written from
//   seo_articles        one row per article, keyed by slug
//   seo_playbooks       edited instructions for the writing stages (the defaults are in seo/playbooks.ts)
//   seo_article_audits  one row per slug from the refresh (decision, Search Console numbers, gap trace)
//   seo_runs            every article, test and refresh that ran: its steps, its cost, its error
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("seo_settings")
    .addColumn("id", "integer", (col) => col.primaryKey())
    .addColumn("data", "jsonb", (col) => col.notNull())
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createTable("seo_keywords")
    .addColumn("id", "serial", (col) => col.primaryKey())
    .addColumn("keyword", "text", (col) => col.notNull())
    .addColumn("slug", "text", (col) => col.notNull().unique())
    .addColumn("status", "text", (col) => col.notNull().defaultTo("pending"))
    .addColumn("priority", "integer")
    .addColumn("attempts", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("last_error", "text")
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createTable("seo_articles")
    .addColumn("id", "serial", (col) => col.primaryKey())
    .addColumn("keyword_id", "integer", (col) =>
      col.references("seo_keywords.id").onDelete("set null"),
    )
    .addColumn("slug", "text", (col) => col.notNull().unique())
    .addColumn("title", "text")
    .addColumn("meta_description", "text")
    .addColumn("excerpt", "text")
    .addColumn("markdown", "text")
    .addColumn("pre_refresh_markdown", "text")
    .addColumn("cms", "text")
    .addColumn("cms_post_id", "text")
    .addColumn("cms_body_hash", "text")
    .addColumn("public_url", "text")
    .addColumn("status", "text", (col) => col.notNull().defaultTo("generated"))
    .addColumn("published_at", "timestamptz")
    .addColumn("last_error", "text")
    .addColumn("created_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createTable("seo_playbooks")
    .addColumn("stage", "text", (col) => col.primaryKey())
    .addColumn("content", "text", (col) => col.notNull())
    .addColumn("updated_at", "timestamptz", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createTable("seo_article_audits")
    .addColumn("slug", "text", (col) => col.primaryKey())
    .addColumn("title", "text")
    .addColumn("dupe_of", "text")
    .addColumn("word_count", "integer", (col) => col.notNull())
    .addColumn("impressions_28d", "double precision")
    .addColumn("clicks_28d", "double precision")
    .addColumn("ctr_28d", "double precision")
    .addColumn("avg_position_28d", "double precision")
    .addColumn("decision", "text", (col) => col.notNull())
    .addColumn("decision_reason", "text", (col) => col.notNull())
    .addColumn("gap_trace", "jsonb", (col) => col.notNull())
    .addColumn("audited_at", "timestamptz", (col) => col.notNull())
    .addColumn("refreshed_at", "timestamptz")
    .execute();

  await db.schema
    .createTable("seo_runs")
    .addColumn("id", "serial", (col) => col.primaryKey())
    .addColumn("kind", "text", (col) => col.notNull())
    .addColumn("label", "text", (col) => col.notNull())
    .addColumn("keyword_id", "integer")
    .addColumn("status", "text", (col) => col.notNull().defaultTo("running"))
    .addColumn("events", "jsonb", (col) => col.notNull().defaultTo(sql`'[]'::jsonb`))
    .addColumn("result", "jsonb")
    .addColumn("usd", "double precision", (col) => col.notNull().defaultTo(0))
    .addColumn("error", "text")
    .addColumn("created_at", "timestamptz", (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn("updated_at", "timestamptz", (col) => col.notNull().defaultTo(sql`now()`))
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("seo_runs").execute();
  await db.schema.dropTable("seo_settings").execute();
  await db.schema.dropTable("seo_article_audits").execute();
  await db.schema.dropTable("seo_playbooks").execute();
  await db.schema.dropTable("seo_articles").execute();
  await db.schema.dropTable("seo_keywords").execute();
}
