import { AdsApiError, type AdsClient } from "./client";
import {
  cachedHealth,
  cachedReportsLagHours,
  type AgentRunContext,
} from "./context";
import { isReportsStale } from "./dates";
import { refuse, type WriteResult } from "./guards";
import { recentDecision } from "./policy";
import { recordAction } from "./store";

export async function runWriteTool(
  ctx: AgentRunContext,
  input: {
    tool: string;
    payload: unknown;
    reason: string;
    campaign?: "testing" | "winners";
    skipSafeguard?: boolean;
  },
  fn: (ads: AdsClient) => Promise<WriteResult>,
): Promise<WriteResult> {
  const dryRun = ctx.dryRun;

  const finish = async (result: WriteResult): Promise<WriteResult> => {
    await recordAction({
      clientKey: ctx.client.client_key,
      customerId: ctx.client.google_ads.customer_id.replace(/-/g,""),
      runId: ctx.runId,
      tool: input.tool,
      payload: input.payload,
      result,
      dryRun,
      reason: input.reason,
      reviewStatus: result.pendingApproval ? "pending" : undefined,
    });
    return result;
  };

  if (!ctx.ads) {
    return finish(refuse("ads_credentials_missing", dryRun));
  }
  if (ctx.writesUsed >= ctx.client.agent.max_writes_per_run) {
    return finish(refuse("write_cap", dryRun));
  }

  if (!input.skipSafeguard) {
    const lagHours = await cachedReportsLagHours(ctx);
    if (isReportsStale(lagHours)) {
      return finish(
        refuse(
          "reports_stale",
          dryRun,
          `reports is ${Math.round(lagHours ?? 0)} hours behind`,
        ),
      );
    }

    const health = await cachedHealth(ctx);
    if (!health.testing.healthy && !health.winners.healthy) {
      return finish(
        refuse("safeguard", dryRun, "testing and winners both unhealthy"),
      );
    }
    if (input.campaign) {
      const snap =
        input.campaign === "testing" ? health.testing : health.winners;
      if (!snap.healthy) {
        return finish(refuse("safeguard", dryRun, snap.reasons.join("; ")));
      }
    }
  }

  try {
    // Budget direction and the removed keyword need the account values first.
    if (input.tool !== "rebalance_budgets" && input.tool !== "remove_negative" &&
        await recentDecision(ctx.client,input.tool,input.payload)) {
      return finish(refuse("recent_decision",dryRun,"Declined or undone in the last 30 days"));
    }
    const result = await fn(ctx.ads);
    if (result.ok && !result.blocked && !result.error && !result.pendingApproval) {
      ctx.writesUsed += 1;
    }
    return finish(result);
  } catch (error) {
    if (error instanceof AdsApiError && error.code === "api_budget") {
      return finish(refuse("api_budget", dryRun));
    }
    return finish({
      ok: false,
      applied: false,
      dryRun,
      error: error instanceof Error ? error.message : "write failed",
    });
  }
}
