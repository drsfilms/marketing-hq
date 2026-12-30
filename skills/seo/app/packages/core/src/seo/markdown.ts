// Minimal markdown -> HTML for the articles: headings, paragraphs, bold, italics, and lists, which is what the writer is
// told to use. A link stays only when its address is in `allowUrls` (the call to action, and the canonical article of a
// duplicate); any other link is reduced to its text, so nothing a model picked up from a page can become a link.

const LINK = /(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/** Drops images and every link that is not allowed, keeping the text. */
export function stripLinks(markdown: string, allowUrls: readonly string[] = []): string {
  return markdown.replace(LINK, (whole, image: string, label: string, href: string) => (image ? "" : allowUrls.includes(href) ? whole : label));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatInline(value: string): string {
  return escapeHtml(value)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(\S(?:.*?\S)?)\*/g, "<em>$1</em>");
}

function inlineMarkdown(value: string, allowUrls: ReadonlySet<string>): string {
  const pieces: string[] = [];
  const pattern = /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    const index = match.index ?? 0;
    pieces.push(formatInline(value.slice(last, index)));
    const label = match[1] ?? "";
    const href = match[2] ?? "";
    if (allowUrls.has(href)) {
      pieces.push(`<a href="${escapeHtml(href)}">${formatInline(label)}</a>`);
    } else {
      pieces.push(formatInline(label));
    }
    last = index + match[0].length;
  }
  pieces.push(formatInline(value.slice(last)));
  return pieces.join("");
}

export function markdownToHtml(
  markdown: string,
  options?: { allowUrls?: string[] },
): string {
  const allowUrls = new Set(options?.allowUrls ?? []);
  const blocks: string[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  let tag = "ul";

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    blocks.push(`<p>${inlineMarkdown(paragraph.join(" "), allowUrls)}</p>`);
    paragraph = [];
  };

  const flushList = (): void => {
    if (list.length === 0) return;
    blocks.push(
      `<${tag}>${list.map((item) => `<li>${inlineMarkdown(item, allowUrls)}</li>`).join("")}</${tag}>`,
    );
    list = [];
  };

  for (const rawLine of stripLinks(markdown, [...allowUrls]).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph(); // a list goes on over an empty line
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      // The CMS shows the title as the H1.
      const level = Math.min(Math.max(heading[1].length, 2), 4);
      blocks.push(`<h${level}>${inlineMarkdown(heading[2], allowUrls)}</h${level}>`);
      continue;
    }

    const listItem = /^(?:[-*]|(\d+)\.)\s+(.+)$/.exec(line);
    if (listItem) {
      flushParagraph();
      const next = listItem[1] ? "ol" : "ul";
      if (next !== tag) flushList();
      tag = next;
      list.push(listItem[2]);
      continue;
    }

    flushList();
    paragraph.push(line);
  }

  flushParagraph();
  flushList();
  return blocks.join("\n");
}
