import { z } from "zod";
import { coreEnv } from "./config";
import { reviewAccount } from "./google-ads/agent";
import { listChanges, propose, review } from "./google-ads/changes";
import { parseBlockedTerms } from "./google-ads/brand-guard";
import { accountKeywords } from "./google-ads/keywords";
import { memoryGet, memorySet } from "./google-ads/memory";
import { formatDroppedNameListNote } from "./google-ads/name-list";
import { overview } from "./google-ads/overview";
import { research, RESEARCH_LIMIT } from "./google-ads/planner";
import { getRun, listRuns, messageOf, spending, startRun, withRun } from "./google-ads/runs";
import { listSearchTerms } from "./google-ads/scoreboard";
import { live, loadClient, loadSettings, mode, saveSettings } from "./google-ads/settings";
import { sync } from "./google-ads/sync";
import { parseClientConfig } from "./google-ads/types";

// The page and app.mjs call use the same addresses.
class NotFound extends Error {}
export async function handleApi(method: string, url: URL, input: unknown, actor = "service"): Promise<Response> {
  try {
    const path = url.pathname.replace(/^\/api\//, "").replace(/\/$/, "");
    return Response.json(await route(method, path, input, url.searchParams, actor));
  } catch (e) {
    const error = e instanceof z.ZodError ? e.issues.map((i) => i.path.join(".") + " " + i.message).join(". ") : messageOf(e);
    return Response.json({ error }, { status: e instanceof NotFound ? 404 : 400 });
  }
}

async function route(method: string, path: string, body: unknown, query: URLSearchParams, actor: string) {
  switch (`${method} ${path}`) {
    case "GET health": return { ok: true };
    case "GET busy": return { busy: (await spending()).running > 0 };
    case "GET settings": return loadSettings();
    case "PUT settings": return saveSettings(body);
    case "GET state": return state();
    case "GET changes": return listChanges();
    case "GET runs": return listRuns();
    case "GET keywords": return keywordPage(z.coerce.number().int().nonnegative().max(10000000).parse(query.get("offset") ?? 0));
    case "POST sync": return { run: await startRun((onStart) => withRun({ kind: "sync", onStart }, async (run) => sync(await loadClient(), run))) };
    case "POST run": return { run: await startRun((onStart) => reviewAccount(false, onStart)) };
    case "POST research": return research(body);
    case "POST seed": {
      const input = z.strictObject({ terms: z.array(z.string()), reviewed: z.literal(true) }).parse(body);
      return withRun({ kind: "seed" }, async (run) => propose(run, await loadClient(), "seed_testing_keywords", { terms: input.terms, reason: "Reviewed list" }, actor));
    }
    case "PUT blocked-terms": {
      const { value } = z.strictObject({ value: z.string().max(16000) }).parse(body);
      parseBlockedTerms(value);
      return withRun({ kind: "blocked terms" }, async () => memorySet("blocked_terms", value));
    }
  }
  const run = path.match(/^runs\/(\d{1,9})$/);
  if (method === "GET" && run) {
    const found = await getRun(Number(run[1]));
    if (found) return found;
  }
  const change = path.match(/^changes\/(\d{1,9})\/(approve|refuse|undo|checked|reconsider)$/);
  if (method === "POST" && change) {
    const decision = z.enum(["approve", "refuse", "undo", "checked", "reconsider"]).parse(change[2]);
    return withRun({ kind: decision }, (r) => review(r, Number(change[1]), decision, actor));
  }
  throw new NotFound("Not found.");
}

export async function keywordPage(offset: number) {
  const s = await loadClient();
  return { ...await accountKeywords(s.google_ads.customer_id), terms: await listSearchTerms(s, { lookbackDays: s.thresholds.lookback_days, sort: "spend", limit: 100, offset }) };
}

export async function state() {
  const settings = await loadSettings(), s = parseClientConfig(settings);
  const spent = await spending();
  return {
    settings, mode: mode(s), writesLive: live(), price: RESEARCH_LIMIT,
    blocked: (await memoryGet(["blocked_terms"]))[0]?.value ?? "",
    note: formatDroppedNameListNote(s.nameListDrops), ...await overview(s), runs: await listRuns(),
    spent: { ...spent, limit24h: coreEnv().DAILY_LIMIT_USD },
  };
}
