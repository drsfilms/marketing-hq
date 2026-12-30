import { createAdsClient, type AdsClient } from "./client";
import { getServingHealth, type CampaignHealth } from "./health";
import { getReportsLagHours } from "./scoreboard";
import type { ClientConfig } from "./types";
import { writesEnabled } from "./types";

export type AgentRunContext = {
  client: ClientConfig;
  runId: string;
  dryRun: boolean;
  ads: AdsClient | null;
  writesUsed: number;
  health: { testing: CampaignHealth; winners: CampaignHealth } | null;
  reportsLagHours?: number | null;
  /** True after this run has asked the reports for lag, including a miss. */
  reportsLagChecked?: boolean;
};

export async function createRunContext(
  client: ClientConfig,
  runId: string,
): Promise<AgentRunContext> {
  return {
    client,
    runId,
    dryRun: !writesEnabled(client),
    ads: await createAdsClient(client, client.agent.max_api_operations_per_run),
    writesUsed: 0,
    health: null,
  };
}

export async function cachedHealth(
  ctx: AgentRunContext,
): Promise<{ testing: CampaignHealth; winners: CampaignHealth }> {
  ctx.health ??= await getServingHealth(ctx.client);
  return ctx.health;
}

export async function cachedReportsLagHours(
  ctx: AgentRunContext,
): Promise<number | null> {
  if (ctx.reportsLagChecked) return ctx.reportsLagHours ?? null;
  try {
    ctx.reportsLagHours = await getReportsLagHours(ctx.client);
  } catch {
    ctx.reportsLagHours = null;
  }
  ctx.reportsLagChecked = true;
  return ctx.reportsLagHours ?? null;
}
