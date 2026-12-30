import { markdownToHtml, stripLinks } from "../markdown";
import type { Settings } from "../settings";
import type { CmsAdapter, CmsPost, GeneratedArticle } from "../types";
import { cmsJson } from "./http";

// Strapi 5. Every Strapi defines its own content types, so there is no "post": the settings name the collection and its
// fields, and `cms.bodyFormat` must match the type of the body field (Blocks, Markdown, or HTML). AGENTS.md says how to read
// them from a Strapi. A write without `status` publishes at once; `status=draft` only touches the draft.

interface StrapiEntry {
  documentId: string;
  publishedAt?: string | null;
  [attribute: string]: unknown;
}

interface StrapiResponse {
  data?: StrapiEntry | StrapiEntry[] | null;
}

// --- Markdown -> Strapi Blocks (Strapi v5 rich-text format) ---------------

type StrapiTextChild = { type: "text"; text: string; bold?: boolean };
type StrapiLinkChild = {
  type: "link";
  url: string;
  children: StrapiTextChild[];
};
type StrapiInline = StrapiTextChild | StrapiLinkChild;
type StrapiBlock =
  | { type: "paragraph"; children: StrapiInline[] }
  | { type: "heading"; level: number; children: StrapiInline[] }
  | {
      type: "list";
      format: "ordered" | "unordered";
      children: { type: "list-item"; children: StrapiInline[] }[];
    };

function parseBold(text: string): StrapiTextChild[] {
  const children: StrapiTextChild[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    const start = remaining.indexOf("**");
    if (start === -1) {
      children.push({ type: "text", text: remaining });
      break;
    }
    if (start > 0) children.push({ type: "text", text: remaining.slice(0, start) });
    const end = remaining.indexOf("**", start + 2);
    if (end === -1) {
      children.push({ type: "text", text: remaining.slice(start) });
      break;
    }
    children.push({
      type: "text",
      text: remaining.slice(start + 2, end),
      bold: true,
    });
    remaining = remaining.slice(end + 2);
  }

  return children.length > 0 ? children : [{ type: "text", text: "" }];
}

function parseInlineText(
  text: string,
  allowUrls: ReadonlySet<string>,
): StrapiInline[] {
  const children: StrapiInline[] = [];
  const pattern = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    children.push(...parseBold(text.slice(last, index)));
    const label = match[1] ?? "";
    const href = match[2] ?? "";
    if (allowUrls.has(href)) {
      children.push({ type: "link", url: href, children: parseBold(label) });
    } else {
      children.push(...parseBold(label));
    }
    last = index + match[0].length;
  }
  children.push(...parseBold(text.slice(last)));
  return children.length > 0 ? children : [{ type: "text", text: "" }];
}

export function markdownToStrapiBlocks(
  markdown: string,
  allowUrls: readonly string[] = [],
): StrapiBlock[] {
  const allowed = new Set(allowUrls);
  const blocks: StrapiBlock[] = [];
  let listItems: string[] | null = null;
  let listFormat: "ordered" | "unordered" = "unordered";

  const flushList = (): void => {
    if (!listItems || listItems.length === 0) {
      listItems = null;
      return;
    }
    blocks.push({
      type: "list",
      format: listFormat,
      children: listItems.map((item) => ({
        type: "list-item" as const,
        children: parseInlineText(item, allowed),
      })),
    });
    listItems = null;
  };

  let paragraph: string[] = [];
  const flushParagraph = (): void => {
    if (paragraph.length) blocks.push({ type: "paragraph", children: parseInlineText(paragraph.join(" "), allowed) });
    paragraph = [];
  };

  for (const rawLine of stripLinks(markdown, allowUrls).replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph(); // a list goes on over an empty line
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({
        type: "heading",
        level: Math.max(heading[1].length, 2),
        children: parseInlineText(heading[2].trim(), allowed),
      });
      continue;
    }

    const unordered = /^[-*]\s+(.+)$/.exec(line);
    if (unordered) {
      flushParagraph();
      if (listItems && listFormat !== "unordered") flushList();
      listFormat = "unordered";
      listItems ??= [];
      listItems.push(unordered[1]);
      continue;
    }

    const ordered = /^\d+\.\s+(.+)$/.exec(line);
    if (ordered) {
      flushParagraph();
      if (listItems && listFormat !== "ordered") flushList();
      listFormat = "ordered";
      listItems ??= [];
      listItems.push(ordered[1]);
      continue;
    }

    flushList();
    paragraph.push(line);
  }

  flushParagraph();
  flushList();
  if (blocks.length === 0) {
    throw new Error("Article body is empty after Markdown-to-Blocks conversion.");
  }
  return blocks;
}

// --- Adapter ----------------------------------------------------------------

export function createStrapiAdapter({ apiUrl, apiToken, cms }: { apiUrl: string; apiToken: string; cms: Settings["cms"] }): CmsAdapter {
  const { fields } = cms;
  const headers = { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" };

  const call = async (path: string, query: Record<string, string>, method = "GET", data?: Record<string, unknown>): Promise<StrapiEntry | null> => {
    const url = new URL(`${apiUrl}/api/${cms.collection}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const answer = await cmsJson<StrapiResponse>("Strapi", url, { method, headers, ...(data && { body: JSON.stringify({ data }) }) }, { missing: method === "GET" });
    if (!answer) return null;
    return (Array.isArray(answer.data) ? answer.data[0] : answer.data) ?? null;
  };
  // Without Draft & Publish every entry is live, and Strapi gives it a publishedAt too: `status=draft` cannot hide it then.
  const toPost = (entry: StrapiEntry): CmsPost => {
    const live = Boolean(entry.publishedAt);
    return {
      id: entry.documentId,
      title: String(entry[fields.title] ?? ""),
      live,
      url: live && cms.publicUrlPattern ? cms.publicUrlPattern.replace("{slug}", encodeURIComponent(String(entry[fields.slug] ?? ""))) : null,
      body: JSON.stringify(entry[fields.body] ?? null),
    };
  };
  const bodyValue = (markdown: string, allowUrls: string[]): unknown => {
    if (cms.bodyFormat === "blocks") return markdownToStrapiBlocks(markdown, allowUrls);
    if (cms.bodyFormat === "html") return markdownToHtml(markdown, { allowUrls });
    return stripLinks(markdown, allowUrls).replace(/<(?=[a-z/!])/gi, "&lt;");
  };
  const payload = (slug: string, article: GeneratedArticle, allowUrls: string[]): Record<string, unknown> => ({
    [fields.title]: article.title,
    [fields.slug]: slug,
    [fields.body]: bodyValue(article.markdown, allowUrls),
    ...(fields.excerpt && { [fields.excerpt]: article.excerpt }),
    ...(fields.metaDescription && { [fields.metaDescription]: article.meta_description }),
  });
  const draftOnly = (live: boolean): Record<string, string> => (live ? {} : { status: "draft" });
  /** The published version when there is one, else the draft: Strapi keeps the two apart. */
  const either = async (path: string, query: Record<string, string>): Promise<CmsPost | null> => {
    const entry = (await call(path, { ...query, status: "published" })) ?? (await call(path, { ...query, status: "draft" }));
    return entry && toPost(entry);
  };

  return {
    name: "Strapi",

    findBySlug: (slug) => either("", { [`filters[${fields.slug}][$eq]`]: slug, "pagination[pageSize]": "1" }),
    get: (id) => either(`/${encodeURIComponent(id)}`, {}),

    async create({ slug, article, allowUrls, live }) {
      const entry = await call("", draftOnly(live), "POST", payload(slug, article, allowUrls));
      if (!entry?.documentId) throw new Error("Strapi did not return the entry it made. This adapter needs Strapi 5.");
      return toPost(entry);
    },

    async updateContent({ id, markdown, allowUrls, live }) {
      await call(`/${encodeURIComponent(id)}`, draftOnly(live), "PUT", { [fields.body]: bodyValue(markdown, allowUrls) });
    },

    async setLive(id, live) {
      const path = `/${encodeURIComponent(id)}`;
      if (live) {
        await call(path, {}, "PUT", {});
        return;
      }
      try {
        await call(`${path}/unpublish`, {}, "POST");
      } catch (error) {
        throw new Error(`Strapi's REST API has no way to take an entry off the site unless a custom "unpublish" route was added to this content type. Unpublish it in Strapi, then press "Check the CMS" here. (${error instanceof Error ? error.message : error})`);
      }
    },
  };
}
