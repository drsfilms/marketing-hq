import { createHmac } from "node:crypto";
import type { CmsAdapter, CmsPost } from "../types";
import { cmsJson } from "./http";

// Ghost Admin API auth is a short-lived HS256 JWT built from the
// id:secret admin key — no SDK needed.

function base64Url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function createGhostJwt(adminApiKey: string): string {
  const [keyId, secretHex] = adminApiKey.split(":");
  if (!keyId || !secretHex) {
    throw new Error(
      "GHOST_ADMIN_API_KEY must use the Ghost Admin API id:secret format.",
    );
  }

  const header = { alg: "HS256", typ: "JWT", kid: keyId };
  const now = Math.floor(Date.now() / 1000);
  const payload = { iat: now, exp: now + 300, aud: "/admin/" };
  const unsigned = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  const signature = createHmac("sha256", Buffer.from(secretHex, "hex"))
    .update(unsigned)
    .digest();
  return `${unsigned}.${base64Url(signature)}`;
}

function adminHeaders(adminApiKey: string): Record<string, string> {
  return {
    Authorization: `Ghost ${createGhostJwt(adminApiKey)}`,
    "Accept-Version": "v6.0",
    "Content-Type": "application/json",
  };
}

interface GhostPost {
  id: string;
  title: string;
  url: string;
  status: string;
  html?: string | null;
  updated_at: string;
}
type Posts = { posts?: GhostPost[] };

export function createGhostAdapter({ apiUrl, adminApiKey }: { apiUrl: string; adminApiKey: string }): CmsAdapter {
  const call = (path: string, query: Record<string, string>, method = "GET", post?: Record<string, unknown>) => {
    const url = new URL(`${apiUrl}/ghost/api/admin/posts/${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return cmsJson<Posts>("Ghost", url, { method, headers: adminHeaders(adminApiKey), ...(post && { body: JSON.stringify({ posts: [post] }) }) }, { missing: method === "GET" });
  };
  const toPost = (p: GhostPost): CmsPost => {
    const live = p.status === "published";
    return { id: p.id, title: p.title, live, url: live ? p.url : null, body: p.html ?? "" };
  };
  const read = async (path: string): Promise<GhostPost | null> => (await call(path, { formats: "html" }))?.posts?.[0] ?? null;

  /** Ghost refuses a change that does not name the version it was made from. */
  const change = async (id: string, query: Record<string, string>, set: (current: GhostPost) => Record<string, unknown>): Promise<void> => {
    const current = await read(`${encodeURIComponent(id)}/`);
    if (!current) throw new Error("The post is no longer in Ghost.");
    await call(`${encodeURIComponent(id)}/`, query, "PUT", { ...set(current), updated_at: current.updated_at });
  };

  return {
    name: "Ghost",

    async findBySlug(slug) {
      const post = await read(`slug/${encodeURIComponent(slug)}/`);
      return post && toPost(post);
    },

    async get(id) {
      const post = await read(`${encodeURIComponent(id)}/`);
      return post && toPost(post);
    },

    async create({ article, slug, html, live }) {
      const made = await call("", { source: "html", formats: "html" }, "POST", {
        title: article.title,
        slug,
        html,
        status: live ? "published" : "draft",
        meta_description: article.meta_description,
        custom_excerpt: article.excerpt.slice(0, 300),
      });
      const post = made?.posts?.[0];
      if (!post) throw new Error("Ghost did not return the post it made.");
      return toPost(post);
    },

    updateContent: ({ id, html }) => change(id, { source: "html" }, () => ({ html })),

    // Without a newsletter in the request, Ghost puts the post on the site and emails nobody.
    setLive: (id, live) => change(id, {}, () => ({ status: live ? "published" : "draft" })),
  };
}
