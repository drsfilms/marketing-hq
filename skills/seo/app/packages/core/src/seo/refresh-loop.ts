import { sql } from "kysely";
import type { Budget } from "@app/client";
import { getDb } from "../db/index";
import { resolveAdapter } from "./cms/index";
import { markdownToHtml } from "./markdown";
import { bodyHash, checkCms, recordPost } from "./publish";
import { readPages, searchHits } from "./research";
import { analyzeRankingGaps, type GapPage } from "./refresh-gap";
import { fetchPageMetrics28d, fetchQueriesForPage, searchConsoleSite, type GscQueryRow } from "./refresh-gsc";
import { draftRefreshRewrite } from "./refresh-rewrite";
import {
  articleHasCta,
  decideArticleRefresh,
  emptyGsc,
  findMissingSubtopics,
  headingsFromPageText,
  isPendingRefreshWrite,
  orderRefreshBatch,
  refreshSkipReason,
  wordCountFromMarkdown,
  type CorpusArticle,
  type GscMetrics,
  type RankingGapAnalysis,
  type RefreshDecision,
  type RefreshDecisionKind,
  type RefreshSkipReason,
} from "./refresh";
import { messageOf, withRun } from "./runs";
import { loadSettings, requireReady, type Settings } from "./settings";
import type { CmsAdapter } from "./types";

// Checks the articles that are on the site against what ranks now, and writes one row per article into seo_article_audits.
// With `write` it also rewrites the ones that need it, in the CMS and here. Title, slug and address never change.

/** Checking one article costs about half a cent; rewriting one $0.05 to $0.10. These are the most they may cost. */
const CHECK_LIMIT_USD = 0.05;
const WRITE_LIMIT_USD = 0.5;
const PAGE_CHARS = 4_000;

export interface RefreshRunOptions {
  /** Rewrite what needs it. Left out, the setting decides. */
  write?: boolean;
  /** Only this article, whatever its age and last check. */
  slug?: string;
  /** Also replace a text that somebody changed in the CMS. */
  overwrite?: boolean;
  onStart?: (runId: number) => void;
}

export interface RefreshRunResult {
  write: boolean;
  published: number;
  eligible: number;
  batch: number;
  decisions: Record<RefreshDecisionKind, number>;
  skipReasons: Record<RefreshSkipReason, number>;
  written: number;
  cmsWrites: number;
  /** Changes that the CMS refused. */
  cmsFailures: number;
}

function loadPublished() {
  return getDb().selectFrom("seo_articles as a").leftJoin("seo_keywords as k", "k.id", "a.keyword_id")
    .select(["a.id", "a.keyword_id", "a.slug", "a.title", "a.markdown", "k.keyword", "a.published_at", "a.pre_refresh_markdown", "a.public_url", "a.cms", "a.cms_post_id", "a.cms_body_hash"])
    .where("a.status", "=", "published").orderBy("a.id").execute();
}
type Published = Awaited<ReturnType<typeof loadPublished>>[number];

function canonicalUrl(slug: string, corpus: CorpusArticle[]): string | null {
  return corpus.find((row) => row.slug === slug)?.public_url ?? null;
}

/** Why this article must not be written over, asked before the rewrite is paid for. */
async function blockedInCms(adapter: CmsAdapter, article: Published, overwrite: boolean): Promise<string | null> {
  if (!article.cms_post_id || article.cms !== adapter.name) return `it is not in ${adapter.name}`;
  const post = await adapter.get(article.cms_post_id);
  if (!post) return `it was deleted in ${adapter.name}`;
  if (!post.live) return `it is a draft in ${adapter.name} now`;
  if (!overwrite && bodyHash(post.body) !== article.cms_body_hash) return `its text was changed in ${adapter.name}, and a rewrite would lose that`;
  return null;
}

export async function runSeoRefresh(options: RefreshRunOptions = {}): Promise<RefreshRunResult> {
  const settings = await loadSettings();
  requireReady(settings);
  const write = options.write ?? settings.refresh.mode === "write";
  const slug = options.slug?.trim() || undefined;
  const adapter = write ? resolveAdapter(settings) : null;
  if (write && !adapter) throw new Error("Rewriting needs the CMS that the articles are in. Choose it in Settings.");
  const articles = slug ? 1 : settings.refresh.batch;
  return withRun({
    kind: "refresh",
    label: `${write ? "Check and rewrite" : "Check"} ${slug ?? "published articles"}`,
    limitUsd: articles * (CHECK_LIMIT_USD + (write ? WRITE_LIMIT_USD : 0)),
    onStart: options.onStart,
  }, ({ budget, emit }) => refresh({ settings, write, slug, overwrite: options.overwrite === true, adapter, budget, emit }));
}

async function refresh({ settings, write, slug, overwrite, adapter, budget, emit }: {
  settings: Settings; write: boolean; slug?: string; overwrite: boolean; adapter: CmsAdapter | null; budget: Budget;
  emit: (stage: string, detail: string) => Promise<void>;
}): Promise<RefreshRunResult> {
  const now = new Date();
  const { thinWords, minAgeDays, batch: batchSize } = settings.refresh;
  const ctaUrl = settings.content.ctaUrl || undefined;

  // What people did in the CMS since the last time.
  await checkCms("all").then(
    ({ checked, changed }) => checked ? emit("cms", `${checked} looked up, ${changed} changed`) : undefined,
    (error) => emit("cms", `Could not look the articles up in the CMS: ${messageOf(error)}`),
  );
  const posts = await loadPublished();
  const urls = posts.map((post) => post.public_url).filter((url): url is string => Boolean(url));

  let property: string | null = null;
  let metrics = new Map<string, GscMetrics>();
  try {
    property = posts.length ? await searchConsoleSite(settings) : null;
    if (property) metrics = await fetchPageMetrics28d(property, urls);
  } catch (error) {
    // Which of two duplicates is the weaker one depends on these numbers, so without them nothing is decided.
    throw new Error(`Search Console did not answer, so nothing was checked or written: ${messageOf(error)}`);
  }
  if (posts.length) await emit("google", property ? `${metrics.size} of ${urls.length} addresses have numbers` : "Google is not connected: working without impressions");
  const gscOf = (post: { public_url: string | null }): GscMetrics => (post.public_url && metrics.get(post.public_url)) || emptyGsc();

  const corpus: CorpusArticle[] = posts.map((post) => ({ slug: post.slug, title: post.title ?? post.slug, impressions_28d: gscOf(post).impressions_28d, public_url: post.public_url }));
  const audits = new Map((await getDb().selectFrom("seo_article_audits").select(["slug", "refreshed_at", "audited_at", "decision"]).execute()).map((row) => [row.slug, row]));

  const skipReasons: Record<RefreshSkipReason, number> = { "no-published-at": 0, "recently-refreshed": 0, "recently-audited": 0, "no-text": 0 };
  const eligible: Array<Published & { wordCount: number; needsCta: boolean; pendingApply: boolean; impressions: number }> = [];
  for (const post of posts) {
    const markdown = post.markdown ?? "";
    const wordCount = wordCountFromMarkdown(markdown);
    const last = audits.get(post.slug);
    const reason = refreshSkipReason({
      publishedAt: post.published_at, refreshedAt: last?.refreshed_at ?? null, auditedAt: last?.audited_at ?? null,
      wordCount, now, minAgeDays, lastDecision: last?.decision ?? null, apply: write,
    });
    if (reason && post.slug !== slug) {
      skipReasons[reason] += 1;
      continue;
    }
    eligible.push({
      ...post, wordCount, needsCta: !articleHasCta(markdown, ctaUrl), impressions: gscOf(post).impressions_28d ?? -1,
      pendingApply: isPendingRefreshWrite(last ? { auditedAt: last.audited_at, refreshedAt: last.refreshed_at, decision: last.decision } : null),
    });
  }
  const batch = slug ? eligible.filter((post) => post.slug === slug) : orderRefreshBatch(eligible, batchSize);
  if (slug && !batch.length) throw new Error(`No article "${slug}" is on the site.`);
  await emit("plan", `${posts.length} on the site, ${eligible.length} due, ${batch.length} now`);

  const decisions: Record<RefreshDecisionKind, number> = { refresh: 0, expand: 0, dedupe: 0, leave: 0 };
  let written = 0;
  let cmsWrites = 0;
  let cmsFailures = 0;
  for (const post of batch) {
    const title = post.title ?? post.slug;
    const markdown = post.markdown ?? "";
    const keyword = post.keyword ?? title;
    const gsc = gscOf(post);

    const { pages, error: searchError } = await rankingPages(keyword, settings, budget);
    const hits = pages.map((page) => ({ url: page.url, title: page.title, snippet: page.snippet, headings: headingsFromPageText(page.text ?? "") }));
    let gapAnalysis: RankingGapAnalysis | undefined;
    if (pages.length) {
      gapAnalysis = await analyzeRankingGaps({ keyword, title, markdown, pages, budget }).catch((error) => {
        console.error(`${post.slug}: gap analysis failed, comparing words instead: ${messageOf(error)}`);
        return { gaps: findMissingSubtopics(markdown, hits, keyword, settings.client.siteUrl), forumInsights: [], source: "heuristic" as const };
      });
    }
    let queries: GscQueryRow[] = [];
    if (property && post.public_url) {
      queries = await fetchQueriesForPage(property, post.public_url).catch((error) => {
        console.error(`${post.slug}: no queries from Search Console: ${messageOf(error)}`);
        return [];
      });
    }

    let decision = decideArticleRefresh({
      slug: post.slug, title, publicUrl: post.public_url, word_count: post.wordCount, keyword, siteUrl: settings.client.siteUrl,
      gsc, gsc_queries: queries, serper: { hits, error: searchError }, corpus, bodyText: markdown, gapAnalysis,
    }, { thinWordThreshold: thinWords });

    let applied = false;
    if (adapter && decision.decision !== "leave") {
      const leave = (why: string): void => { decision = { ...decision, decision: "leave", decision_reason: why }; };
      try {
        const blocked = await blockedInCms(adapter, post, overwrite);
        const canonical = decision.dupe_of ? canonicalUrl(decision.dupe_of, corpus) : null;
        if (blocked) leave(`Not rewritten: ${blocked}. (${decision.decision}: ${decision.decision_reason})`);
        else if (decision.decision === "dedupe" && !canonical) leave(`Not rewritten: the address of ${decision.dupe_of} is not known, so there is nothing to point to.`);
        else {
          const { serper } = decision.gap_trace;
          const rewrite = await draftRefreshRewrite({
            keyword, title, slug: post.slug, decision: decision.decision as Exclude<RefreshDecisionKind, "leave">,
            missingSubtopics: serper.missing_subtopics ?? [], forumInsights: serper.forum_insights ?? [],
            rankingPages: pages, gscQueries: queries, markdown, settings, canonicalUrl: canonical, budget,
          });
          if ("rejection" in rewrite) leave(`The rewrite was not good enough and was thrown away: ${rewrite.rejection}`);
          else {
            const allowUrls = [ctaUrl, canonical].filter((url): url is string => Boolean(url));
            cmsWrites += 1;
            try {
              await adapter.updateContent({ id: post.cms_post_id as string, markdown: rewrite.markdown, html: markdownToHtml(rewrite.markdown, { allowUrls }), allowUrls, live: true });
            } catch (error) {
              cmsFailures += 1;
              throw error;
            }
            await getDb().updateTable("seo_articles").set({ pre_refresh_markdown: post.pre_refresh_markdown ?? markdown, markdown: rewrite.markdown, updated_at: now }).where("id", "=", post.id).execute();
            applied = true;
            written += 1;
            const after = await adapter.get(post.cms_post_id as string);
            if (after) await recordPost(post, adapter.name, after, true);
          }
        }
      } catch (error) {
        // Counted as done, so the article waits like the others instead of being first in every batch.
        if (!applied) leave(`Not rewritten: ${messageOf(error)}`);
        else console.error(`${post.slug}: written, but not looked up again: ${messageOf(error)}`);
      }
    }

    decisions[decision.decision] += 1;
    await saveAudit(post.slug, title, post.wordCount, gsc, decision, now, applied);
    await emit(post.slug, `${applied ? "rewritten" : decision.decision}: ${decision.decision_reason}`);
  }
  return { write, published: posts.length, eligible: eligible.length, batch: batch.length, decisions, skipReasons, written, cmsWrites, cmsFailures };
}

/** Google's first page with the text of its pages. An error means: do not rewrite because of this. */
async function rankingPages(keyword: string, settings: Settings, budget: Budget): Promise<{ pages: GapPage[]; error: string | null }> {
  try {
    const hits = await searchHits(keyword, settings, budget);
    const texts = new Map((await readPages(hits.map((hit) => hit.url), budget, PAGE_CHARS)).map((p) => [p.url, p]));
    return { pages: hits.map((hit, i) => ({ rank: i + 1, title: hit.title, url: hit.url, snippet: hit.snippet, text: texts.get(hit.url)?.text ?? "" })), error: null };
  } catch (error) {
    return { pages: [], error: messageOf(error) };
  }
}

async function saveAudit(slug: string, title: string, wordCount: number, gsc: GscMetrics, decision: RefreshDecision, now: Date, applied: boolean): Promise<void> {
  const row = {
    title,
    dupe_of: decision.dupe_of,
    word_count: wordCount,
    ...gsc,
    decision: decision.decision,
    decision_reason: decision.decision_reason,
    gap_trace: sql`${JSON.stringify(decision.gap_trace)}::jsonb`,
    audited_at: now,
  };
  await getDb().insertInto("seo_article_audits").values({ slug, ...row, refreshed_at: applied ? now : null })
    .onConflict((oc) => oc.column("slug").doUpdateSet({ ...row, ...(applied ? { refreshed_at: now } : {}) })).execute();
}
