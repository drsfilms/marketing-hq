import type { CmsAdapter, CmsPost } from "../types";
import { cmsJson } from "./http";

// WordPress REST API with an application password. context=edit is what shows drafts and the unrendered body.

interface WordPressPost {
  id: number;
  link: string;
  status: string;
  title: { raw?: string; rendered?: string };
  content: { raw?: string; rendered?: string };
}

export function createWordPressAdapter({ url, username, applicationPassword }: { url: string; username: string; applicationPassword: string }): CmsAdapter {
  const headers = {
    Authorization: `Basic ${Buffer.from(`${username}:${applicationPassword}`).toString("base64")}`,
    "Content-Type": "application/json",
  };
  const call = <T>(path: string, body?: Record<string, unknown>) =>
    cmsJson<T>("WordPress", `${url}/wp-json/wp/v2/posts${path}`, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers }, { missing: !body });
  const toPost = (p: WordPressPost): CmsPost => {
    const live = p.status === "publish";
    return { id: String(p.id), title: p.title?.raw ?? p.title?.rendered ?? "", live, url: live ? p.link : null, body: p.content?.raw ?? "" };
  };

  return {
    name: "WordPress",

    async findBySlug(slug) {
      const posts = await call<WordPressPost[]>(`?slug=${encodeURIComponent(slug)}&status=publish,future,draft,pending,private&context=edit`);
      if (!posts) throw new Error("WordPress has no REST API at this address.");
      return posts[0] ? toPost(posts[0]) : null;
    },

    async get(id) {
      const post = await call<WordPressPost>(`/${encodeURIComponent(id)}?context=edit`);
      return post && post.status !== "trash" ? toPost(post) : null;
    },

    async create({ article, slug, html, live }) {
      const post = await call<WordPressPost>("?context=edit", {
        title: article.title,
        slug,
        content: html,
        excerpt: article.excerpt,
        status: live ? "publish" : "draft",
      });
      if (!post?.id) throw new Error("WordPress did not return the post it made.");
      return toPost(post);
    },

    async updateContent({ id, html }) {
      await call(`/${encodeURIComponent(id)}`, { content: html });
    },

    async setLive(id, live) {
      await call(`/${encodeURIComponent(id)}`, { status: live ? "publish" : "draft" });
    },
  };
}
