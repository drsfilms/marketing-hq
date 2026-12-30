import { review } from "./agent";
import { loadClientConfig } from "./config";
import { createRunContext, type AgentRunContext } from "./context";
import { appendDroppedNameListNote } from "./name-list";
import { createRun, failStaleRuns, finishRun } from "./store";
import { paid } from "./model";
import { createRequire } from "node:module";
const load = createRequire(import.meta.url);
import { writesEnabled, type LoadedClientConfig } from "./types";

function withDropNote(report: string, client: LoadedClientConfig): string {
  return appendDroppedNameListNote(report, client.nameListDrops);
}

export type AdsAgentRunResult = {
  runId: string;
  status: "succeeded" | "failed";
  report: string;
  infrastructure: boolean;
};

export async function runAdsAgent(): Promise<AdsAgentRunResult> {
  return load("../../../src/database.js").exclusive("google-agent", async () => {
    await load("../../../src/config_store.js").refresh(true);
    const client = loadClientConfig();
    // Only the worker with the agent lease can start a run.
    await failStaleRuns(client.client_key);
    await paid.recover(true);
    if (!client.agent.paused) await load("../../../src/sync.js").prepare("google");
    return paid.withRun("agent",2,() => execute(client));
  });
}
async function execute(client:LoadedClientConfig): Promise<AdsAgentRunResult> {
  const dryRun = !writesEnabled(client);
  const runId = await createRun(client.client_key, dryRun);
  console.log(`[${new Date().toISOString()}] ${runId} started (writes ${dryRun ? "OFF" : "ON"})`);
  if (client.agent.paused) {
    const report = `SKIPPED: agent paused — ${client.agent.paused}`;
    await finishRun({
      id: runId,
      status: "succeeded",
      report,
      messages: { events: [{ type: "text", text: report }] },
    });
    return { runId, status: "succeeded", report, infrastructure: false };
  }
  let ctx: AgentRunContext;
  try {
    ctx = await createRunContext(client, runId);
  } catch (error) {
    // Malformed GOOGLE_ADS_CREDENTIALS (and similar setup errors) must
    // not strand a `running` row — finishRun never ran when this sat
    // above the try.
    const report = withDropNote(
      error instanceof Error ? error.message : "bad Ads config",
      client,
    );
    await finishRun({
      id: runId,
      status: "failed",
      report,
      messages: { events: [{ type: "text", text: report }] },
    });
    return { runId, status: "failed", report, infrastructure: true };
  }
  const today = load("../../../src/sync.js").today(load("../../../src/config_store.js").zone("google"));
  const prompt = [
    `Run today's account review for ${client.client_key}.`,
    `Date: ${today}.`,
    `WRITES_ENABLED=${writesEnabled(client)}.`,
    `LOOP_OWNS_PROMOTIONS=${client.agent.loop_owns_promotions}.`,
  ].join(" ");

  try {
    const result = await review(ctx,prompt);
    const trace = result.trace;
    const report = withDropNote(
      result.text.trim() || "No report produced.",
      client,
    );
    const status = result.error ? "failed" : "succeeded";
    await finishRun({ id: runId, status, report, messages: trace });
    return {
      runId,
      status,
      report,
      infrastructure: Boolean(result.error),
    };
  } catch (error) {
    const report = withDropNote(
      error instanceof Error ? error.message : "agent failed",
      client,
    );
    await finishRun({
      id: runId,
      status: "failed",
      report,
      messages: { events: [{ type: "text", text: report }] },
    });
    return { runId, status: "failed", report, infrastructure: true };
  }
}
