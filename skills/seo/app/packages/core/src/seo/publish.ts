import { createHash } from "node:crypto";
import { getDb } from "../db/index";
import { resolveAdapter } from "./cms/index";
import { markdownToHtml } from "./markdown";
import { messageOf } from "./runs";
import { loadSettings, type Settings } from "./settings";
import type { CmsAdapter, CmsPost } from "./types";

// Moving articles between here and the CMS. An article is `generated` (only here), `draft` (in the CMS, not on the site) or
// `published`. Its keyword has the same status.

export interface Sent {
  status: "draft" | "published";
  url: string | null;
  note: string;
}

export const bodyHash = (body: string): string => createHash("sha256").update(body).digest("hex");

function adapterOf(settings: Settings): CmsAdapter {
  const adapter = resolveAdapter(settings);
  if (!adapter) throw new Error("No CMS is chosen in Settings.");
  return adapter;
}

async function loadArticle(id: number) {
  const article = await getDb().selectFrom("seo_articles").selectAll().where("id", "=", id).executeTakeFirst();
  if (!article) throw new Error("There is no such article.");
  return article;
}

/** Saves what the CMS says about an article. `wrote`: the body there is the one that was just sent. */
export async function recordPost(article: { id: number; keyword_id: number | null; published_at: Date | null }, cms: string, post: CmsPost | null, wrote = false): Promise<void> {
  const db = getDb();
  const status = !post ? "generated" : post.live ? "published" : "draft";
  await db.updateTable("seo_articles").set({
    status,
    cms: post ? cms : null,
    cms_post_id: post?.id ?? null,
    public_url: post?.url ?? null,
    published_at: post?.live ? article.published_at ?? new Date() : null,
    ...(wrote && post ? { cms_body_hash: bodyHash(post.body) } : {}),
    last_error: null,
    updated_at: new Date(),
  }).where("id", "=", article.id).execute();
  if (article.keyword_id !== null) {
    await db.updateTable("seo_keywords").set({ status, last_error: null, updated_at: new Date() }).where("id", "=", article.keyword_id).where("status", "!=", "generating").execute();
  }
}

/** Puts an article into the CMS as a draft or live. One that is there already is not written over, only put on the site. */
export async function sendArticle(id: number, live: boolean): Promise<Sent> {
  const settings = await loadSettings();
  const adapter = adapterOf(settings);
  const article = await loadArticle(id);
  try {
    if (!article.markdown || !article.title) throw new Error("This article has no text.");
    let post = article.cms_post_id && article.cms === adapter.name ? await adapter.get(article.cms_post_id) : null;
    let wrote = false;
    if (!post) {
      const same = await adapter.findBySlug(article.slug);
      // The same slug and title: an earlier try got as far as the CMS. Another title: somebody else's post.
      if (same && same.title !== article.title) throw new Error(`${adapter.name} already has another post at "${article.slug}": "${same.title}".`);
      if (same) post = same;
    }
    if (!post) {
      const allowUrls = settings.content.ctaUrl ? [settings.content.ctaUrl] : [];
      const { title, meta_description, excerpt, markdown } = article;
      post = await adapter.create({
        slug: article.slug,
        article: { title, meta_description: meta_description ?? "", excerpt: excerpt ?? "", markdown },
        html: markdownToHtml(markdown, { allowUrls }),
        allowUrls,
        live,
      });
      wrote = true;
      // Saved at once: if the next step fails, the post is not made twice.
      await recordPost(article, adapter.name, post, true);
    }
    if (live && !post.live) await adapter.setLive(post.id, true);
    post = (await adapter.get(post.id)) ?? post;
    await recordPost(article, adapter.name, post, wrote);
    const status = post.live ? "published" : "draft";
    const note = post.live
      ? `On the site through ${adapter.name}${post.url ? `: ${post.url}` : ""}${live ? "" : " (it was live already, or this CMS has no drafts)"}`
      : live ? `${adapter.name} still says it is a draft.` : `A draft in ${adapter.name}. Nobody sees it until it is published.`;
    return { status, url: post.url, note };
  } catch (error) {
    await getDb().updateTable("seo_articles").set({ last_error: messageOf(error).slice(0, 2000), updated_at: new Date() }).where("id", "=", id).execute();
    throw error;
  }
}

/** Takes an article off the site and keeps it as a draft in the CMS. */
export async function unpublishArticle(id: number): Promise<Sent> {
  const adapter = adapterOf(await loadSettings());
  const article = await loadArticle(id);
  if (article.status !== "published" || !article.cms_post_id) throw new Error("This article is not on the site.");
  await adapter.setLive(article.cms_post_id, false);
  const post = await adapter.get(article.cms_post_id);
  await recordPost(article, adapter.name, post);
  if (post?.live) throw new Error(`${adapter.name} still shows it on the site.`);
  return { status: "draft", url: null, note: `Off the site. It is a draft in ${adapter.name}.` };
}

/** Asks the CMS about its articles, so one that a person published, unpublished or deleted there is right here too. */
export async function checkCms(only: "drafts" | "all" = "all"): Promise<{ checked: number; changed: number }> {
  const settings = await loadSettings();
  if (settings.cms.type === "none") return { checked: 0, changed: 0 };
  const adapter = adapterOf(settings);
  const articles = await getDb().selectFrom("seo_articles").select(["id", "keyword_id", "status", "cms_post_id", "public_url", "published_at"])
    .where("cms", "=", adapter.name).where("cms_post_id", "is not", null).where("status", "in", only === "all" ? ["draft", "published"] : ["draft"]).orderBy("id").execute();
  let changed = 0;
  const queue = [...articles];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let a = queue.shift(); a; a = queue.shift()) {
      const post = await adapter.get(a.cms_post_id as string);
      const status = !post ? "generated" : post.live ? "published" : "draft";
      if (status === a.status && (post?.url ?? null) === a.public_url) continue;
      await recordPost(a, adapter.name, post);
      changed += 1;
    }
  }));
  return { checked: articles.length, changed };
}
