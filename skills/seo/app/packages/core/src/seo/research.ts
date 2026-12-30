// What Google shows for a keyword and what the ranking pages say, before anything is written.
//
//   Google's first page   $0.00015, with two backups (searchPage in shared/web/client/seo.js)
//   the ranking pages     $0.00015 each, with one backup (page in steps.js)
//   pages found by Exa    $0.004, only when too few ranking pages can be read
//
// Every source is best-effort for an article: with none, the prompts tell the model to stay non-specific.

import { runFirst, type Budget } from "@app/client";
import { searchPage } from "@app/client/seo";
import { page, webPages } from "@app/client/steps";
import { isForumUrl, isOwnUrl } from "./refresh";
import type { Settings } from "./settings";

const PAGES = 5;
const ENOUGH_PAGES = 2;
const PAGE_CHARS = 2_500;
/** The brief is in three prompts. */
const MAX_BRIEF_CHARS = 16_000;

export interface SearchHit {
  url: string;
  title: string;
  snippet: string | null;
}

export interface PageText {
  url: string;
  title: string | null;
  text: string;
}

export interface ResearchBrief {
  /** One markdown block, put into the prompts. */
  text: string;
  sources: { title: string; url: string }[];
  /** What did not answer. */
  problems: string[];
}

async function googlePage(keyword: string, settings: Settings, budget: Budget) {
  return (await runFirst(searchPage({ q: keyword, country: settings.market.country, language: settings.market.language }), { budget })).output;
}

/** Google's first page for a keyword. Throws when no source answers. */
export async function searchHits(keyword: string, settings: Settings, budget: Budget): Promise<SearchHit[]> {
  return (await googlePage(keyword, settings, budget)).organic.slice(0, 10).map((r) => ({ url: r.url, title: r.title, snippet: r.snippet || null }));
}

/** The text of these pages. A page that cannot be read is left out. */
export async function readPages(urls: string[], budget: Budget, chars: number): Promise<PageText[]> {
  const read = await Promise.all([...new Set(urls)].map(async (url): Promise<PageText | null> => {
    try {
      const { output } = await runFirst(page(url, { chars }), { budget });
      return output.text?.trim() ? { url, title: output.title || null, text: output.text.trim() } : null;
    } catch {
      return null;
    }
  }));
  return read.filter((p): p is PageText => p !== null);
}

export async function buildResearchBrief(keyword: string, settings: Settings, budget: Budget): Promise<ResearchBrief | null> {
  const lines: string[] = [];
  const problems: string[] = [];
  const list = (title: string, items: string[]) => {
    if (items.length) lines.push("", `### ${title}`, ...items.map((item) => `- ${item}`));
  };

  let pages: PageText[] = [];
  try {
    const google = await googlePage(keyword, settings, budget);
    const organic = google.organic.slice(0, 10);
    lines.push("### Top organic results");
    organic.forEach((r, i) => lines.push(`${i + 1}. "${r.title}" (${r.url})`, ...(r.snippet ? [`   ${r.snippet}`] : [])));
    list("People also ask", google.questions.slice(0, 6));
    list("Related searches", google.related.slice(0, 6));
    const readable = organic.map((r) => r.url).filter((url) => !isForumUrl(url) && !isOwnUrl(url, settings.client.siteUrl));
    pages = await readPages(readable.slice(0, PAGES), budget, PAGE_CHARS);
  } catch (error) {
    problems.push(`Google's results: ${error instanceof Error ? error.message : error}`);
  }

  if (pages.length < ENOUGH_PAGES) {
    try {
      const { output } = await runFirst(webPages(keyword, { num: PAGES, chars: PAGE_CHARS }), { budget });
      const known = new Set(pages.map((p) => p.url));
      for (const found of output) {
        if (found.url && found.text?.trim() && !known.has(found.url) && !isOwnUrl(found.url, settings.client.siteUrl)) pages.push({ url: found.url, title: found.title || null, text: found.text.trim() });
      }
    } catch (error) {
      problems.push(`page texts: ${error instanceof Error ? error.message : error}`);
    }
  }

  if (pages.length) lines.push("", "### What the ranking pages say");
  for (const p of pages) lines.push("", `#### ${p.title ?? "Untitled"} (${p.url})`, p.text);
  if (!lines.length) return null;
  return {
    text: lines.join("\n").trim().slice(0, MAX_BRIEF_CHARS),
    sources: pages.map((p) => ({ title: p.title ?? p.url, url: p.url })),
    problems,
  };
}
