import { getDb } from "../db/index";

// The keyword queue.

export interface ImportSummary {
  imported: number;
  /** Lines whose slug is in the queue already. */
  skipped: number;
  /** Keywords that need a slug as the second column, because none can be made from their letters. */
  unusable: string[];
}

export function slugifyKeyword(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 90)
    .replace(/(^-|-$)/g, "");
}

/**
 * One `keyword[, slug[, priority]]` per line, with or without a header. The lowest priority number is written first. A line
 * whose slug exists already is skipped, so importing the same list twice changes nothing.
 */
export async function importKeywordsCsv(csv: string): Promise<ImportSummary> {
  const db = getDb();
  let imported = 0;
  let skipped = 0;
  const unusable: string[] = [];

  const lines = csv
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines[0] && /^keyword\s*,/i.test(lines[0])) lines.shift();

  for (const line of lines) {
    const [keywordRaw, slugRaw, priorityRaw] = line
      .split(",")
      .map((part) => part.trim());
    const slug = slugifyKeyword(slugRaw || keywordRaw || "");
    if (!keywordRaw || !slug) {
      unusable.push(line.slice(0, 200));
      continue;
    }
    const parsed = priorityRaw ? Number.parseInt(priorityRaw, 10) : NaN;
    const result = await db
      .insertInto("seo_keywords")
      .values({
        keyword: keywordRaw,
        slug,
        priority: Number.isFinite(parsed) ? parsed : null,
      })
      .onConflict((oc) => oc.column("slug").doNothing())
      .executeTakeFirst();
    if (Number(result.numInsertedOrUpdatedRows ?? 0) > 0) {
      imported += 1;
    } else {
      skipped += 1;
    }
  }

  return { imported, skipped, unusable };
}

/**
 * Removes a keyword and its article from here. A post in the CMS stays as it is, so an article that is on the site has to be
 * taken off first when that is what is wanted.
 */
export async function deleteKeyword(id: number): Promise<{ inCms: string | null }> {
  return getDb().transaction().execute(async (trx) => {
    const keyword = await trx.selectFrom("seo_keywords").select(["slug", "status"]).where("id", "=", id).forUpdate().executeTakeFirst();
    if (!keyword) throw new Error("There is no such keyword.");
    if (keyword.status === "generating") throw new Error("Its article is being written now. Delete it when that is over.");
    const articles = await trx.deleteFrom("seo_articles").where("keyword_id", "=", id).returning(["cms", "cms_post_id"]).execute();
    await trx.deleteFrom("seo_article_audits").where("slug", "=", keyword.slug).execute();
    await trx.deleteFrom("seo_keywords").where("id", "=", id).execute();
    return { inCms: articles.find((a) => a.cms_post_id)?.cms ?? null };
  });
}
