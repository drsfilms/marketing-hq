import * as google from "@app/client/google-ads";
import { isDeepStrictEqual as same } from "node:util";
import { sql, type Selectable } from "kysely";
import { getDb } from "../db/index";
import type { Database } from "../db/types";
import type { BrandVerdict } from "./brand-guard";
import { localDay } from "./dates";
import { getServingHealth } from "./health";
import { changes, manual } from "./inputs";
import { keywords } from "./keywords";
import { judge } from "./model";
import { json, messageOf, type Run } from "./runs";
import { getScoreboard, testingTotals, waste } from "./scoreboard";
import { connectionProblems, loadClient, loadSettings, mode, roles } from "./settings";
import { freshness, stateRows } from "./sync";
import { normKey, parseClientConfig, words, type LoadedClientConfig } from "./types";
import { addNegative, pauseAdGroup, promoteSearchTerm, rebalanceBudgets, removeNegative, seedTestingKeywords, type Draft } from "./writes";

type Action = Selectable<Database["google_ads_actions"]>;
type Amounts = { testingDaily: number; winnersDaily: number };
export type Plan = {
  validateOnly?: boolean;
  brand?: { term: string; verdict: BrandVerdict };
  campaigns: string[]; statuses: string[]; operations: unknown[]; previous?: Amounts; resources?: string[]; increase?: boolean;
  negative?: { term: string; matchType: string | null };
};
const schemas = { ...changes, ...manual };
type Tool = keyof typeof schemas;

export function listChanges() {
  const actions = getDb().selectFrom("google_ads_actions");
  return actions.selectAll().where((eb) => eb.or([
    eb("status", "in", ["waiting", "unknown"]), eb("id", "in", actions.select("id").orderBy("id", "desc").limit(200)),
  ])).orderBy("id", "desc").execute();
}
async function action(id: number) {
  return getDb().selectFrom("google_ads_actions").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

// Only a failed guard or a changed proposal ends a review before sending.
class Refusal extends Error {}

function reserve(run: Run, s: LoadedClientConfig, count: number) {
  if (run.operations + count > s.agent.max_api_operations_per_run) throw new Error("api_budget");
  run.operations += count;
}

async function guards(run: Run, s: LoadedClientConfig, tool: Tool, input: Record<string, unknown>, undo: boolean) {
  const source = s.google_ads.customer_id;
  const problems = connectionProblems(s);
  if (problems.length) throw new Error(problems.join(" "));
  if (run.writes >= s.agent.max_writes_per_run) throw new Error("write_cap");
  const sync = await freshness(source);
  if (sync.stale || !sync.account) throw new Error("data_stale");
  const unresolved = await getDb().selectFrom("google_ads_actions").select("id").where("status", "in", ["unknown", "sending"]).executeTakeFirst();
  if (unresolved) throw new Error(`Check change #${unresolved.id} in Google Ads first. Its result is unknown.`);
  if (sync.account.status !== "ENABLED") throw new Refusal("Check the account status.");
  if (undo) return;
  const health = await getServingHealth(s, sync);
  const target = tool === "seed_testing_keywords" ? "testing" : input.campaign;
  if ((!health.testing.healthy && target !== "winners") || (!health.winners.healthy && target !== "testing")) {
    throw new Error("safeguard — check serving health.");
  }
}

async function accountZone(source: string) {
  return (await stateRows(source, "account"))[0].timeZone;
}

async function openingAmounts(source: string, resources: string[], current: Amounts): Promise<Amounts> {
  const zone = await accountZone(source);
  const when = sql<Date>`coalesce(applied_at, sent_at)`;
  const actions = await getDb().selectFrom("google_ads_actions").select(["plan", "input", "status"])
    .where("source", "=", source).where("tool", "=", "rebalance_budgets").where("status", "in", ["applied", "undone", "checked"])
    .where(sql<boolean>`timezone(${zone}, ${when})::date = ${localDay(zone)}::date`).orderBy(when, "desc").orderBy("id", "desc").execute();
  // Walk back to the opening amounts. A later write can confirm a lost answer.
  const first = new Map<string, number>();
  let next: Plan | undefined;
  for (const { plan, input, status } of actions) {
    if (!plan?.previous || !plan.resources) continue;
    const [testing, winners] = plan.resources;
    if (status === "checked") {
      const matches = (ids?: string[], amounts?: Amounts) => ids?.[0] === testing && ids[1] === winners &&
        amounts?.testingDaily === input.testingDaily && amounts?.winnersDaily === input.winnersDaily;
      if (!matches(resources, current) && !matches(next?.resources, next?.previous)) continue;
    } else {
      next = plan;
    }
    first.set(testing, plan.previous.testingDaily);
    first.set(winners, plan.previous.winnersDaily);
  }
  return { testingDaily: first.get(resources[0]) ?? current.testingDaily, winnersDaily: first.get(resources[1]) ?? current.winnersDaily };
}

// Only these live reads can supply the resources used by a write.
async function prepare(run: Run, s: LoadedClientConfig, tool: Tool, input: Record<string, unknown>, undo?: Action, cached?: Plan["brand"]) {
  const source = s.google_ads.customer_id;
  const ids = roles.map((r) => s.campaigns[`${r}_campaign_id`]);
  if (ids.some((id) => !id) || new Set(ids).size !== 3) throw new Refusal("campaigns_not_configured");
  if (undo && (!same(ids, undo.plan?.campaigns) || undo.status !== "applied")) throw new Refusal("The original change or campaigns changed.");
  reserve(run, s, 2);
  const campaigns = await google.campaigns(source);
  const assigned = ids.map((id) => campaigns.find((c) => c.id === id));
  if (assigned.some((c) => !c || c.status === "REMOVED")) throw new Refusal("Check the three campaigns.");
  if (assigned.slice(0, 2).some((c) => c?.channelType !== "SEARCH")) throw new Refusal("Testing and Winners must be Search campaigns.");
  const plan: Plan = { campaigns: ids, operations: [], statuses: assigned.map((c) => c!.status) };
  const draft: Draft = {
    keywords: { positives: [], negatives: [] }, groups: [], budgets: [], terms: testingTotals,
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
        if (result.ok && !result.error && !(await waste(s, args))) throw new Refusal("The search terms do not meet the waste threshold.");
        return result;
      }
      case "remove_negative": {
        const args = changes.remove_negative.parse(input);
        const row = draft.keywords.negatives.find((n) => n.resourceName === args.resourceName);
        if (!row || !args.resourceName.startsWith(`customers/${source}/`)) throw new Refusal("Check the negative in Google Ads.");
        if (undo && (normKey(String(undo.input.term)) !== normKey(row.term) || undo.input.matchType !== row.matchType)) throw new Refusal("The negative changed.");
        const owner = row.scope === "campaign" ? "campaignCriteria/" + row.campaignId : "adGroupCriteria/" + row.adGroupId;
        if (!args.resourceName.startsWith(`customers/${source}/${owner}~`)) throw new Refusal("Wrong negative owner.");
        plan.negative = { term: row.term, matchType: row.matchType };
        return removeNegative(draft, s, { ...args, dryRun });
      }
      case "promote_search_term":
        return promoteSearchTerm(draft, s, { ...changes.promote_search_term.parse(input), dryRun,
          judge: async (client, term) => {
            const verdict = cached?.term === term ? cached.verdict : await judge(run.budget)(client, term);
            if (verdict) plan.brand = { term, verdict };
            return verdict;
          },
        });
      case "pause_ad_group":
      case "resume_ad_group": {
        const args = schemas[tool].parse(input);
        const result = await pauseAdGroup(draft, s, { ...args, dryRun, resume: tool === "resume_ad_group" });
        if (result.ok && tool === "pause_ad_group") {
          const { rows } = await getScoreboard(s, [s.thresholds.lookback_days], "ad_group");
          const row = rows.find((r) => r.campaign === "winners" && r.adGroupId === args.adGroupId);
          const limits = s.winners_guardrails;
          if (!row || row.spend < limits.demote_min_spend || (row.cpa != null && row.cpa <= limits.target_cpa * limits.demote_cpa_multiple)) {
            throw new Refusal("The group does not meet the pause threshold.");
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
            b.resourceName !== `customers/${source}/campaignBudgets/${b.id}` || !/^\d+$/.test(b.id)) throw new Refusal("Check the live daily budgets.");
          if (i < 2 && (b.explicitlyShared || b.referenceCount !== 1 || campaigns.filter((x) => x.budgetId === b.id).length !== 1)) {
            throw new Refusal("Cannot change a shared budget.");
          }
          return { campaignId: ids[i], daily: b.amount, resourceName: b.resourceName };
        });
        plan.resources = draft.budgets.map((b) => b.resourceName);
        const [t, w] = draft.budgets;
        plan.previous = { testingDaily: t.daily, winnersDaily: w.daily };
        if (undo && (!undo.plan?.previous || !same(undo.plan.resources, plan.resources) || t.daily !== undo.input.testingDaily || w.daily !== undo.input.winnersDaily)) {
          throw new Refusal("Budgets changed after this change.");
        }
        plan.increase = args.testingDaily > t.daily || args.winnersDaily > w.daily;
        const start = undo ? undefined : await openingAmounts(source, plan.resources, plan.previous);
        return rebalanceBudgets(draft, s, { ...args, dryRun, start, restore: undo?.plan?.previous });
      }
    }
  };
  const result = await build();
  if (!result.ok || result.error || !plan.operations.length) {
    const reason = [result.blocked, result.error].filter(Boolean).join(" ") || "Nothing to change.";
    if (result.blocked === "classifier_unavailable" || result.blocked === "blocked_terms_unreadable") throw new Error(reason);
    throw new Refusal(reason);
  }
  return { plan, result };
}

function decisionKey(input: Action["input"], plan: Plan | null) {
  const { reason, term, ...rest } = input;
  const campaigns = plan?.campaigns;
  const previous = plan?.previous;
  if (previous) {
    const budget = (["testingDaily", "winnersDaily"] as const).map((side, i) => ({
      campaign: campaigns?.[i], direction: Math.sign(Number(input[side]) - previous[side]),
    }));
    return { budget };
  }
  if (input.scope || plan?.negative) {
    const campaign = campaigns?.[input.campaign === "testing" ? 0 : 1];
    const group = input.scope === "ad_group" ? input.adGroupId : String(input.resourceName).match(/adGroupCriteria\/(\d+)~/)?.[1];
    return { campaign, group, term: words(String(term ?? plan?.negative?.term)) };
  }
  return { campaigns, rest, term: typeof term === "string" ? words(term) : term };
}

async function checkDeclined(row: Action, plan: Plan) {
  const recent = await getDb().selectFrom("google_ads_actions").select(["input", "updated_at", "plan"])
    .where("source", "=", row.source).where("tool", "=", row.tool)
    .where(sql<boolean>`(status = 'undone' or (status = 'refused' and
      (refused_by is not null or result->>'reason' = 'Declined by a person.')))`)
    .where("updated_at", ">", sql<Date>`now() - interval '30 days'`).orderBy("updated_at", "desc").execute();
  const key = decisionKey(row.input, plan);
  let needsReview = false;
  for (const r of recent) {
    const prior = decisionKey(r.input, r.plan);
    if (same(prior, key)) throw new Refusal("A person declined this on " + localDay(await accountZone(row.source), r.updated_at) + ".");
    if (key.budget?.some((side, i) => side.direction && same(side, prior.budget?.[i]))) needsReview = true;
  }
  return needsReview;
}

async function addedHere(row: Action, plan: Plan) {
  // Both operations create the negative first. Verify its identity as well as its name.
  const additions = await getDb().selectFrom("google_ads_actions").select(["tool", "input"])
    .where("source", "=", row.source).where("status", "=", "applied").where("tool", "in", ["add_negative", "promote_search_term"])
    .where(sql<boolean>`result->'resourceNames'->>0 = ${row.input.resourceName}`).execute();
  return additions.some(({ tool, input }) => (tool === "promote_search_term" ? "EXACT" : input.matchType) === plan.negative?.matchType &&
    normKey(String(input.term)) === normKey(plan.negative?.term ?? ""));
}

async function settle(row: Action, status: string, result: Record<string, unknown>, plan?: Plan, actor?: string) {
  await getDb().transaction().execute(async (tx) => {
    await tx.updateTable("google_ads_actions").set({
      status, result: json(result), updated_at: new Date(), ...(plan && { plan: json(plan) }),
      ...(status === "waiting" && { approved_by: null, sending_run: null, sent_at: null }),
      ...(status === "applied" && { applied_at: new Date() }),
      ...(actor && status === "refused" && { refused_by: actor }),
      ...(actor && status === "checked" && { checked_by: actor }),
    })
      .where("id", "=", row.id).where("status", "=", row.status).returning("id").executeTakeFirstOrThrow();
    if (row.undo_of && status === "applied") {
      await tx.updateTable("google_ads_actions").set({ status: "undone", undo_by: row.undo_by, updated_at: new Date() })
        .where("id", "=", row.undo_of).where("status", "=", "applied").returning("id").executeTakeFirstOrThrow();
    }
  });
  return { ...result, id: row.id, status, applied: status === "applied" };
}

export async function propose(run: Run, s: LoadedClientConfig, tool: Tool, data: unknown, actor?: string, undoOf?: number) {
  const input = schemas[tool].parse(data);
  const row = await getDb().insertInto("google_ads_actions").values({
    run_id: run.id, tool, source: s.google_ads.customer_id, input: json(input), status: "checking",
    undo_of: undoOf, undo_by: undoOf ? actor : null, seeded_by: tool === "seed_testing_keywords" ? actor : null,
  }).returningAll().executeTakeFirstOrThrow();
  return execute(run, s, row);
}

async function execute(run: Run, s: LoadedClientConfig, row: Action, approver?: string) {
  const approving = row.status === "waiting";
  const source = s.google_ads.customer_id, tool = row.tool as Tool;
  const validateOnly = mode(s) === "off";
  let pending = row;
  try {
    if (row.source !== source || !Object.hasOwn(schemas, tool)) throw new Refusal("Wrong customer or action.");
    await guards(run, s, tool, row.input, !!row.undo_of);
    const { plan, result } = await prepare(run, s, tool, row.input, row.undo_of ? await action(row.undo_of) : undefined, row.plan?.brand);
    if (approving) {
      // Proposals saved before verdicts were recorded still need the full check.
      const { brand, ...request } = plan;
      if (!same(row.plan, row.plan?.brand ? plan : request)) throw new Refusal("The live state or the proposed change has changed.");
    }
    const agent = run.kind === "agent" || run.kind === "daily";
    const needsReview = agent && (await checkDeclined(row, plan) || (tool === "remove_negative" && !await addedHere(row, plan)));
    const waiting = await getDb().selectFrom("google_ads_actions").select(["id", "plan", "undo_of"]).where("status", "=", "waiting")
      .where("id", "!=", row.id).execute();
    if (waiting.some((w) => same(w.plan?.operations, plan.operations) || (row.undo_of && w.undo_of === row.undo_of))) throw new Error("Already waiting for review.");
    await guards(run, s, tool, row.input, !!row.undo_of);
    if (!same(s, await loadClient())) throw new Error("Settings changed. Review again.");
    reserve(run, s, plan.operations.length);
    run.writes++;
    if (!approving && !validateOnly && (mode(s) === "ask" || run.kind === "reconsider" || plan.increase || needsReview)) return settle(row, "waiting", result, plan);

    // Commit the exact request before sending. Never hold a transaction across a network call.
    pending = await getDb().transaction().execute(async (tx) => {
      await tx.selectFrom("google_ads_runs").select("id").where("id", "=", run.id).where("status", "=", "running").forUpdate().executeTakeFirstOrThrow();
      await tx.selectFrom("google_ads_settings").select("id").where("id", "=", 1).forUpdate().executeTakeFirstOrThrow();
      if (!same(s, parseClientConfig(await loadSettings(tx)))) throw new Error("Settings changed. Review again.");
      return tx.updateTable("google_ads_actions").set({ status: "sending", approved_by: approver, sending_run: run.id,
        plan: json({ ...plan, validateOnly }), sent_at: new Date(), updated_at: new Date() })
        .where("id", "=", row.id).where("status", "=", row.status).returningAll().executeTakeFirstOrThrow();
    });
    const answer = await google.mutate(source, plan.operations, { validateOnly });
    const names: string[] = (answer.mutateOperationResponses ?? []).flatMap((r: Record<string, { resourceName?: string }>) =>
      Object.values(r).map((v) => v.resourceName).filter(Boolean));
    if (!validateOnly && (answer.partialFailureError || names.length !== plan.operations.length)) throw new Error("Incomplete answer. Check Google Ads.");
    return await settle(pending, validateOnly ? "validated" : "applied", { ...result, applied: !validateOnly, resourceNames: names });
  } catch (error) {
    const { sent, providerStatus } = error as { sent?: boolean | null; providerStatus?: number };
    if (approving && pending.status === "sending" && sent === false &&
        (providerStatus == null || [401, 403, 429].includes(providerStatus))) {
      return settle(pending, "waiting", { ok: false, error: messageOf(error) }, row.plan!);
    }
    if (approving && pending.status === "waiting" && !(error instanceof Refusal)) {
      return { id: row.id, status: "waiting", ok: false, applied: false, error: messageOf(error) };
    }
    const unknown = pending.status === "sending" && !validateOnly && sent !== false;
    const outcome = await settle(pending, unknown ? "unknown" : "refused", { ok: false, error: messageOf(error) });
    if ((error as { code?: string }).code === "BUDGET") throw error;
    return outcome;
  }
}

export async function review(run: Run, id: number, decision: "approve" | "refuse" | "undo" | "checked" | "reconsider", actor: string) {
  const s = await loadClient(), row = await action(id);
  if (decision === "reconsider" && !row.undo_of && (row.status === "undone" ||
      (row.status === "refused" && (row.refused_by || row.result?.reason === "Declined by a person.")))) {
    const ids = roles.map((r) => s.campaigns[`${r}_campaign_id`]);
    if (row.source !== s.google_ads.customer_id || !same(ids, row.plan?.campaigns)) throw new Error("The campaigns changed.");
    return propose(run, s, row.tool as Tool, row.input, actor);
  }
  if (decision === "checked" && row.status === "unknown") return settle(row, "checked", { ...row.result, checked: true }, undefined, actor);
  if (decision === "refuse" && row.status === "waiting") return settle(row, "refused", { reason: "Declined by a person." }, undefined, actor);
  if (decision === "approve" && row.status === "waiting") return execute(run, s, row, actor);
  if (decision !== "undo" || row.status !== "applied" || row.undo_of) throw new Error("This change is no longer available.");
  const reason = `Undo #${id}`;
  switch (row.tool) {
    case "add_negative":
      return propose(run, s, "remove_negative", { reason, campaign: row.input.campaign, resourceName: (row.result?.resourceNames as string[])?.[0] }, actor, id);
    case "pause_ad_group":
      return propose(run, s, "resume_ad_group", { reason, campaign: "winners", adGroupId: row.input.adGroupId }, actor, id);
    case "rebalance_budgets":
      return propose(run, s, "rebalance_budgets", { reason, ...row.plan?.previous }, actor, id);
    default: throw new Error("This change cannot be undone.");
  }
}
