import { sql } from "kysely";
import { getDb } from "../db/index";
import { resolveAdapter } from "./cms/index";
import { ARTICLE_LIMIT_USD, generateArticle } from "./generate";
import { sendArticle } from "./publish";
import { messageOf, withRun } from "./runs";
import { loadSettings, requireReady } from "./settings";

export interface PipelineResult {
  keyword: string;
  slug: string;
  articleId: number;
  title: string;
  /** generated: only here. draft: in the CMS, not on the site. */
  status: "generated" | "draft" | "published";
  publicUrl: string | null;
}

/** After this many failures in a row only a person starts a keyword again, so a broken one cannot cost money every day. */
const MAX_ATTEMPTS = 3;
const RETRY_AFTER_HOURS = 12;

/**
 * Takes the keyword named, or the next one in the queue, or returns null. One UPDATE claims it: with a select first, the
 * daily job and a click could take the same keyword. SKIP LOCKED makes the second one take the next keyword.
 */
async function claim(keywordId?: number) {
  const db = getDb();
  const set = { status: "generating", last_error: null, updated_at: new Date() };
  if (keywordId !== undefined) {
    return db.updateTable("seo_keywords").set(set).where("id", "=", keywordId).where("status", "in", ["pending", "failed", "generated"])
      .returning(["id", "keyword", "slug"]).executeTakeFirst();
  }
  return db.updateTable("seo_keywords").set(set)
    .where("id", "=", (eb) => eb.selectFrom("seo_keywords as k").select("k.id")
      .where((w) => w.or([
        w("k.status", "=", "pending"),
        w.and([w("k.status", "=", "failed"), w("k.attempts", "<", MAX_ATTEMPTS), w("k.updated_at", "<", new Date(Date.now() - RETRY_AFTER_HOURS * 3_600_000))]),
      ]))
      .orderBy(sql`(k.status = 'failed')`).orderBy(sql`k.priority asc nulls last`).orderBy("k.created_at").orderBy("k.id")
      .limit(1).forUpdate().skipLocked())
    .returning(["id", "keyword", "slug"]).executeTakeFirst();
}

/**
 * Writes one article and saves it here. Whether it then goes to the CMS, as a draft or live, is the `publish` setting (off
 * until somebody changes it). Returns null when the queue is empty.
 */
export async function runSeoPipeline(options: { keywordId?: number; onStart?: (runId: number) => void } = {}): Promise<PipelineResult | null> {
  const settings = await loadSettings();
  requireReady(settings);
  // A CMS that cannot be reached for lack of a secret is found out before the article is paid for.
  if (settings.publish !== "off") resolveAdapter(settings);
  const db = getDb();
  const keyword = await claim(options.keywordId);
  if (!keyword) {
    if (options.keywordId === undefined) return null;
    throw new Error("This keyword is being written now, or its article is already in the CMS.");
  }
  const mark = (set: { status: string; last_error?: string | null; attempts?: number }) =>
    db.updateTable("seo_keywords").set({ ...set, updated_at: new Date() }).where("id", "=", keyword.id).execute();

  return withRun({ kind: "article", label: keyword.keyword, keywordId: keyword.id, limitUsd: ARTICLE_LIMIT_USD, onStart: options.onStart }, async ({ budget, emit }) => {
    let article: { id: number; title: string };
    try {
      const made = await generateArticle({ keyword: keyword.keyword, settings, budget, emit });
      const content = { title: made.title, meta_description: made.meta_description, excerpt: made.excerpt, markdown: made.markdown, status: "generated", last_error: null };
      const { id } = await db.insertInto("seo_articles").values({ keyword_id: keyword.id, slug: keyword.slug, ...content })
        .onConflict((oc) => oc.column("slug").doUpdateSet({ keyword_id: keyword.id, ...content, updated_at: new Date() }))
        .returning("id").executeTakeFirstOrThrow();
      await mark({ status: "generated", attempts: 0 });
      article = { id, title: made.title };
    } catch (error) {
      await db.updateTable("seo_keywords").set({ status: "failed", last_error: messageOf(error).slice(0, 2000), attempts: sql`attempts + 1`, updated_at: new Date() }).where("id", "=", keyword.id).execute();
      throw error;
    }

    const base = { keyword: keyword.keyword, slug: keyword.slug, articleId: article.id, title: article.title };
    if (settings.publish === "off" || settings.cms.type === "none") {
      await emit("done", "Saved here. Sending to the CMS is off.");
      return { ...base, status: "generated" as const, publicUrl: null };
    }
    try {
      const sent = await sendArticle(article.id, settings.publish === "live");
      await emit("cms", sent.note);
      return { ...base, status: sent.status, publicUrl: sent.url };
    } catch (error) {
      // The article is paid for and saved, so the keyword is not "failed": it can be sent again without writing it again.
      throw new Error(`The article is written and saved here, but it did not reach the CMS: ${messageOf(error)}`);
    }
  });
}

/** What the daily job does: as many articles as the setting says. */
export async function runDaily(): Promise<{ written: number; failed: number; reason?: string }> {
  const settings = await loadSettings();
  if (settings.daily === 0) return { written: 0, failed: 0, reason: "The daily job is off (Settings: articles a day is 0)." };
  let written = 0;
  let failed = 0;
  for (let i = 0; i < settings.daily; i += 1) {
    try {
      if (!(await runSeoPipeline())) return { written, failed, reason: "The queue is empty." };
      written += 1;
    } catch (error) {
      failed += 1;
      console.error(messageOf(error));
      // No key or no money: the next keyword would fail the same way.
      if ((error as { fatal?: boolean }).fatal) break;
    }
  }
  return { written, failed };
}
