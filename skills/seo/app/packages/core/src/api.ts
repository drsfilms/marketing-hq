import { connected } from "@app/client/google";
import { sql } from "kysely";
import { getDb } from "./db/index";
import { missingSecrets } from "./seo/cms/index";
import { ARTICLE_LIMIT_USD, generateArticle } from "./seo/generate";
import { deleteKeyword, importKeywordsCsv } from "./seo/manage";
import { markdownToHtml } from "./seo/markdown";
import { loadSeoMetrics } from "./seo/metrics";
import { runSeoPipeline } from "./seo/pipeline";
import { DEFAULT_PLAYBOOKS, loadPlaybooks, PLAYBOOK_STAGES, resetPlaybook, savePlaybook, withDefaults } from "./seo/playbooks";
import { checkCms, sendArticle, unpublishArticle } from "./seo/publish";
import { runSeoRefresh } from "./seo/refresh-loop";
import { busy, getRun, listRuns, messageOf, spending, startRun, withRun } from "./seo/runs";
import { loadSettings, missingSettings, requireReady, saveSettings } from "./seo/settings";

// Everything the page does, as JSON. The page and `app.mjs call` use the same addresses.

class NotFound extends Error {}
type Body = Record<string, unknown>;

export async function handleApi(method: string, url: URL, input: unknown): Promise<Response> {
  const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "").split("/").map(decodeURIComponent);
  const body: Body = typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Body) : {};
  try {
    return Response.json(await route(method, path, body));
  } catch (error) {
    if (!(error instanceof NotFound)) console.error(`${method} ${url.pathname}: ${messageOf(error)}`);
    return Response.json({ error: messageOf(error) }, { status: error instanceof NotFound ? 404 : 400 });
  }
}

const number = (value: string): number => {
  if (!/^\d{1,9}$/.test(value)) throw new NotFound("Not found.");
  return Number(value);
};

async function route(method: string, [what, id = "", action = ""]: string[], body: Body): Promise<unknown> {
  switch (`${method} ${what}${id && "/x"}${action && `/${action}`}`) {
    case "GET health": return { ok: true };
    case "GET busy": return { busy: busy() };
    case "GET state": return state();
    case "GET metrics": return loadSeoMetrics();

    case "GET settings": return loadSettings();
    case "PUT settings": return saveSettings(body);

    case "POST keywords": {
      if (typeof body.csv !== "string" || !body.csv.trim()) throw new Error("Send { csv }: one keyword per line, optionally with a slug and a priority.");
      return importKeywordsCsv(body.csv);
    }
    case "DELETE keywords/x": return deleteKeyword(number(id));
    case "POST keywords/x/write": return { run: await startRun((onStart) => runSeoPipeline({ keywordId: number(id), onStart })) };
    case "POST write": return { run: await startRun((onStart) => runSeoPipeline({ onStart })) };

    case "GET runs": return listRuns();
    case "GET runs/x": return (await getRun(number(id))) ?? missing("run");

    case "GET articles/x": return article(number(id));
    case "POST articles/x/draft": return sendArticle(number(id), false);
    case "POST articles/x/publish": return sendArticle(number(id), true);
    case "POST articles/x/unpublish": return unpublishArticle(number(id));
    case "POST cms/x": if (id !== "check") return missing("page"); return checkCms("all");

    case "GET playbooks": return playbooks();
    case "PUT playbooks/x": await savePlaybook(id, body.content); return playbooks();
    case "DELETE playbooks/x": await resetPlaybook(id); return playbooks();
    case "POST test": return { run: await startTest(body) };

    case "POST refresh": {
      if (body.slug !== undefined && typeof body.slug !== "string") throw new Error("slug must be text.");
      return { run: await startRun((onStart) => runSeoRefresh({ write: body.write === true, slug: body.slug as string | undefined, overwrite: body.overwrite === true, onStart })) };
    }
    default: return missing("page");
  }
}

function missing(what: string): never {
  throw new NotFound(`There is no such ${what}.`);
}

async function state() {
  const db = getDb();
  const settings = await loadSettings();
  const [keywords, counts, audits, runs, spent] = await Promise.all([
    db.selectFrom("seo_keywords as k").leftJoin("seo_articles as a", "a.keyword_id", "k.id")
      .select(["k.id", "k.keyword", "k.slug", "k.status", "k.priority", "k.last_error", "a.id as article_id", "a.title", "a.public_url", "a.cms", "a.last_error as article_error", "a.updated_at as article_at"])
      .orderBy(sql`array_position(array['generating','failed','generated','draft','pending','published'], k.status)`)
      .orderBy(sql`k.priority asc nulls last`).orderBy("k.created_at").orderBy("k.id").limit(500).execute(),
    db.selectFrom("seo_keywords").select(["status", sql<number>`count(*)::int`.as("n")]).groupBy("status").execute(),
    db.selectFrom("seo_article_audits").selectAll().orderBy("audited_at", "desc").orderBy("slug").limit(200).execute(),
    listRuns(),
    spending(),
  ]);
  return {
    settings,
    missing: missingSettings(settings),
    cms: { missingSecrets: missingSecrets(settings.cms.type) },
    google: connected(),
    keywords,
    counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
    audits,
    runs,
    spent,
  };
}

async function article(id: number) {
  const row = await getDb().selectFrom("seo_articles").selectAll().where("id", "=", id).executeTakeFirst();
  if (!row) return missing("article");
  const { ctaUrl } = (await loadSettings()).content;
  const { cms_body_hash: _, ...rest } = row;
  // markdownToHtml escapes everything and only lets the call to action stay a link, so the page can show it as it is.
  return { ...rest, html: markdownToHtml(row.markdown ?? "", { allowUrls: ctaUrl ? [ctaUrl] : [] }) };
}

async function playbooks() {
  const texts = await loadPlaybooks();
  return PLAYBOOK_STAGES.map(({ key, label }) => ({ key, label, content: texts[key], changed: texts[key] !== DEFAULT_PLAYBOOKS[key] }));
}

/** Writes an article with the texts in the editor, saved or not, and keeps it only in its run. */
async function startTest(body: Body): Promise<number> {
  const keyword = typeof body.keyword === "string" ? body.keyword.trim().slice(0, 200) : "";
  if (!keyword) throw new Error("Type a keyword to test with.");
  const settings = await loadSettings();
  requireReady(settings);
  const texts = body.playbooks && typeof body.playbooks === "object" ? withDefaults({ ...(await loadPlaybooks()), ...(body.playbooks as Body) }) : await loadPlaybooks();
  return startRun((onStart) => withRun({ kind: "test", label: keyword, limitUsd: ARTICLE_LIMIT_USD, onStart }, ({ budget, emit }) =>
    generateArticle({ keyword, settings, playbooks: texts, budget, emit })));
}
