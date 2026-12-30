import * as google from "@app/client/google-ads";
import { isDeepStrictEqual as same } from "node:util";
import type { Selectable } from "kysely";
import { getDb } from "../db/index";
import type { Database } from "../db/types";
import { getServingHealth } from "./health";
import { changes, manual } from "./inputs";
import { keywords } from "./keywords";
import { judge } from "./model";
import { json, messageOf, type Run } from "./runs";
import { getScoreboard, listSearchTerms, waste } from "./scoreboard";
import { connectionProblems, loadClient, loadSettings, mode, roles } from "./settings";
import { freshness } from "./sync";
import { normKey, parseClientConfig, type LoadedClientConfig } from "./types";
import { addNegative, pauseAdGroup, promoteSearchTerm, rebalanceBudgets, removeNegative, seedTestingKeywords, type Draft } from "./writes";

type Action = Selectable<Database["google_ads_actions"]>;
type Amounts = { testingDaily: number; winnersDaily: number };
export type Plan = {
  validateOnly?: boolean;
  campaigns: string[]; statuses: string[]; operations: unknown[]; previous?: Amounts; resources?: string[]; increase?: boolean;
  negative?: { term: string; matchType: string | null };
};
const schemas = { ...changes, ...manual };
type Tool = keyof typeof schemas;

export function listChanges() {
  return getDb().selectFrom("google_ads_actions").selectAll().orderBy("id", "desc").execute();
}
async function action(id: number) {
  return getDb().selectFrom("google_ads_actions").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

function reserve(run: Run, s: LoadedClientConfig, count: number) {
  if (run.operations + count > s.agent.max_api_operations_per_run) throw new Error("api_budget");
  run.operations += count;
}

async function guards(run: Run, s: LoadedClientConfig, tool: Tool, input: Record<string, unknown>) {
  const source = s.google_ads.customer_id;
  const problems = connectionProblems(s);
  if (problems.length) throw new Error(problems.join(" "));
  if (run.writes >= s.agent.max_writes_per_run) throw new Error("write_cap");
  const sync = await freshness(source);
  if (sync.stale || !sync.account) throw new Error("data_stale");
  const unresolved = await getDb().selectFrom("google_ads_actions").select("id").where("status", "in", ["unknown", "sending"]).executeTakeFirst();
  if (unresolved) throw new Error(`Check change #${unresolved.id} in Google Ads first. Its result is unknown.`);
  if (sync.account.status !== "ENABLED") throw new Error("Check the account status.");
  const health = await getServingHealth(s);
  const target = tool === "seed_testing_keywords" ? "testing" : input.campaign;
  if ((!health.testing.healthy && target !== "winners") || (!health.winners.healthy && target !== "testing")) {
    throw new Error("safeguard — check serving health.");
  }
}

// Only these live reads can supply the resources used by a write.
async function prepare(run: Run, s: LoadedClientConfig, tool: Tool, input: Record<string, unknown>, undo?: Action) {
  const source = s.google_ads.customer_id;
  const ids = roles.map((r) => s.campaigns[`${r}_campaign_id`]);
  if (ids.some((id) => !id) || new Set(ids).size !== 3) throw new Error("campaigns_not_configured");
  if (undo && (!same(ids, undo.plan?.campaigns) || undo.status !== "applied")) throw new Error("The original change or campaigns changed.");
  reserve(run, s, 2);
  const campaigns = await google.campaigns(source);
  const assigned = ids.map((id) => campaigns.find((c) => c.id === id));
  if (assigned.some((c) => !c || c.status === "REMOVED")) throw new Error("Check the three campaigns.");
  if (assigned.slice(0, 2).some((c) => c?.channelType !== "SEARCH")) throw new Error("Testing and Winners must be Search campaigns.");
  const plan: Plan = { campaigns: ids, operations: [], statuses: assigned.map((c) => c!.status) };
  const draft: Draft = {
    keywords: { positives: [], negatives: [] }, groups: [], budgets: [], terms: listSearchTerms,
    prepare: (ops) => { plan.operations = ops; },
  };
  const dryRun = mode(s) === "off";
  if (tool !== "rebalance_budgets") {
    reserve(run, s, 1);
    draft.groups = (await google.adGroups(source)).sort((a, b) => a.id.localeCompare(b.id));
    if (tool !== "pause_ad_group" && tool !== "resume_ad_group") {
      reserve(run, s, 4);
      draft.keywords = keywords(await google.keywords(source), await google.campaignNegatives(source), await google.sharedNegatives(source));
    }
  }
  const build = async () => {
    switch (tool) {
      case "add_negative": {
        const args = changes.add_negative.parse(input);
        const result = await addNegative(draft, s, { ...args, dryRun });
        if (result.ok && !result.error && !(await waste(s, args))) throw new Error("The search terms do not meet the waste threshold.");
        return result;
      }
      case "remove_negative": {
        const args = changes.remove_negative.parse(input);
        const row = draft.keywords.negatives.find((n) => n.resourceName === args.resourceName);
        if (!row || !args.resourceName.startsWith(`customers/${source}/`)) throw new Error("Check the negative in Google Ads.");
        if (undo && (normKey(String(undo.input.term)) !== normKey(row.term) || undo.input.matchType !== row.matchType)) throw new Error("The negative changed.");
        const owner = row.scope === "campaign" ? "campaignCriteria/" + row.campaignId : "adGroupCriteria/" + row.adGroupId;
        if (!args.resourceName.startsWith(`customers/${source}/${owner}~`)) throw new Error("Wrong negative owner.");
        plan.negative = { term: row.term, matchType: row.matchType };
        return removeNegative(draft, s, { ...args, dryRun });
      }
      case "promote_search_term":
        return promoteSearchTerm(draft, s, { ...changes.promote_search_term.parse(input), dryRun, judge: judge(run.budget) });
      case "pause_ad_group":
      case "resume_ad_group": {
        const args = schemas[tool].parse(input);
        const result = await pauseAdGroup(draft, s, { ...args, dryRun, resume: tool === "resume_ad_group" });
        if (result.ok && tool === "pause_ad_group") {
          const { rows } = await getScoreboard(s, [s.thresholds.lookback_days], "ad_group");
          const row = rows.find((r) => r.campaign === "winners" && r.adGroupId === args.adGroupId);
          const limits = s.winners_guardrails;
          if (!row || row.spend < limits.demote_min_spend || (row.cpa != null && row.cpa <= limits.target_cpa * limits.demote_cpa_multiple)) {
            throw new Error("The group does not meet the pause threshold.");
          }
        }
        return result;
      }
      case "seed_testing_keywords":
        return seedTestingKeywords(draft, s, { ...manual.seed_testing_keywords.parse(input), dryRun });
      case "rebalance_budgets": {
        const args = changes.rebalance_budgets.parse(input);
        const changed = await getDb().selectFrom("google_ads_actions").select("id").where("run_id", "=", run.id)
          .where("tool", "=", tool).where("status", "in", ["applied", "waiting", "validated"]).executeTakeFirst();
        if (changed) throw new Error("One budget change per run.");
        reserve(run, s, 1);
        const budgets = await google.budgets(source);
        draft.budgets = assigned.map((c, i) => {
          const b = budgets.find((b) => b.id === c?.budgetId);
          if (!b || !b.amount || b.amount !== c?.budgetAmount || b.period !== "DAILY" || b.status !== "ENABLED" ||
            b.resourceName !== `customers/${source}/campaignBudgets/${b.id}` || !/^\d+$/.test(b.id)) throw new Error("Check the live daily budgets.");
          if (i < 2 && (b.explicitlyShared || b.referenceCount !== 1 || campaigns.filter((x) => x.budgetId === b.id).length !== 1)) {
            throw new Error("Cannot change a shared budget.");
          }
          return { campaignId: ids[i], daily: b.amount, resourceName: b.resourceName };
        });
        plan.resources = draft.budgets.map((b) => b.resourceName);
        const [t, w] = draft.budgets;
        plan.previous = { testingDaily: t.daily, winnersDaily: w.daily };
        if (undo && (!same(undo.plan?.resources, plan.resources) || t.daily !== undo.input.testingDaily || w.daily !== undo.input.winnersDaily)) {
          throw new Error("Budgets changed after this change.");
        }
        plan.increase = args.testingDaily > t.daily || args.winnersDaily > w.daily;
        return rebalanceBudgets(draft, s, { ...args, dryRun, restoring: !!undo });
      }
    }
  };
  const result = await build();
  if (!result.ok || result.error || !plan.operations.length) throw new Error([result.blocked, result.error].filter(Boolean).join(" ") || "Nothing to change.");
  return { plan, result };
}

async function settle(row: Action, status: string, result: Record<string, unknown>, plan?: Plan) {
  await getDb().transaction().execute(async (tx) => {
    await tx.updateTable("google_ads_actions").set({ status, result: json(result), updated_at: new Date(), ...(plan && { plan: json(plan) }) })
      .where("id", "=", row.id).where("status", "=", row.status).returning("id").executeTakeFirstOrThrow();
    if (row.undo_of && status === "applied") {
      await tx.updateTable("google_ads_actions").set({ status: "undone", updated_at: new Date() })
        .where("id", "=", row.undo_of).where("status", "=", "applied").returning("id").executeTakeFirstOrThrow();
    }
  });
  return { ...result, id: row.id, status, applied: status === "applied" };
}

export async function propose(run: Run, s: LoadedClientConfig, tool: Tool, data: unknown, undoOf?: number) {
  const input = schemas[tool].parse(data);
  const row = await getDb().insertInto("google_ads_actions").values({
    run_id: run.id, tool, source: s.google_ads.customer_id, input: json(input), status: "checking", undo_of: undoOf,
  }).returningAll().executeTakeFirstOrThrow();
  return execute(run, s, row);
}

async function execute(run: Run, s: LoadedClientConfig, row: Action) {
  const approving = row.status === "waiting";
  const source = s.google_ads.customer_id, tool = row.tool as Tool;
  const validateOnly = mode(s) === "off";
  let pending = row;
  try {
    if (row.source !== source || !Object.hasOwn(schemas, tool)) throw new Error("Wrong customer or action.");
    await guards(run, s, tool, row.input);
    const { plan, result } = await prepare(run, s, tool, row.input, row.undo_of ? await action(row.undo_of) : undefined);
    if (approving && !same(row.plan, plan)) throw new Error("The live state or the proposed change has changed.");
    const waiting = await getDb().selectFrom("google_ads_actions").select(["id", "plan", "undo_of"]).where("status", "=", "waiting")
      .where("id", "!=", row.id).execute();
    if (waiting.some((w) => same(w.plan?.operations, plan.operations) || (row.undo_of && w.undo_of === row.undo_of))) throw new Error("Already waiting for review.");
    await guards(run, s, tool, row.input);
    if (!same(s, await loadClient())) throw new Error("Settings changed. Review again.");
    reserve(run, s, plan.operations.length);
    run.writes++;
    if (!approving && !validateOnly && (mode(s) === "ask" || plan.increase)) return settle(row, "waiting", result, plan);

    // Commit the exact request before sending. Never hold a transaction across a network call.
    pending = await getDb().transaction().execute(async (tx) => {
      await tx.selectFrom("google_ads_runs").select("id").where("id", "=", run.id).where("status", "=", "running").forUpdate().executeTakeFirstOrThrow();
      await tx.selectFrom("google_ads_settings").select("id").where("id", "=", 1).forUpdate().executeTakeFirstOrThrow();
      if (!same(s, parseClientConfig(await loadSettings(tx)))) throw new Error("Settings changed. Review again.");
      return tx.updateTable("google_ads_actions").set({ status: "sending", sending_run: run.id, plan: json({ ...plan, validateOnly }), updated_at: new Date() })
        .where("id", "=", row.id).where("status", "=", row.status).returningAll().executeTakeFirstOrThrow();
    });
    const answer = await google.mutate(source, plan.operations, { validateOnly });
    const names: string[] = (answer.mutateOperationResponses ?? []).flatMap((r: Record<string, { resourceName?: string }>) =>
      Object.values(r).map((v) => v.resourceName).filter(Boolean));
    if (!validateOnly && (answer.partialFailureError || names.length !== plan.operations.length)) throw new Error("Incomplete answer. Check Google Ads.");
    return await settle(pending, validateOnly ? "validated" : "applied", { ...result, applied: !validateOnly, resourceNames: names });
  } catch (error) {
    const sent = (error as { sent?: boolean | null }).sent;
    const unknown = pending.status === "sending" && !validateOnly && sent !== false;
    const outcome = await settle(pending, unknown ? "unknown" : "refused", { ok: false, error: messageOf(error) });
    if ((error as { code?: string }).code === "BUDGET") throw error;
    return outcome;
  }
}

export async function review(run: Run, id: number, decision: "approve" | "refuse" | "undo" | "checked") {
  const s = await loadClient(), row = await action(id);
  if (decision === "checked" && row.status === "unknown") return settle(row, "checked", { ...row.result, checked: true });
  if (decision === "refuse" && row.status === "waiting") return settle(row, "refused", { reason: "Declined by a person." });
  if (decision === "approve" && row.status === "waiting") return execute(run, s, row);
  if (decision !== "undo" || row.status !== "applied" || row.undo_of) throw new Error("This change is no longer available.");
  const reason = `Undo #${id}`;
  switch (row.tool) {
    case "add_negative":
      return propose(run, s, "remove_negative", { reason, campaign: row.input.campaign, resourceName: (row.result?.resourceNames as string[])?.[0] }, id);
    case "pause_ad_group":
      return propose(run, s, "resume_ad_group", { reason, campaign: "winners", adGroupId: row.input.adGroupId }, id);
    case "rebalance_budgets":
      return propose(run, s, "rebalance_budgets", { reason, ...row.plan?.previous }, id);
    default: throw new Error("This change cannot be undone.");
  }
}
