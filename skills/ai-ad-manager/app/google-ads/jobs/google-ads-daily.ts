import { destroyDb } from "../core/db/index";
import { runAdsAgent } from "../core/google-ads/run";

import { createRequire } from "node:module";
const load = createRequire(import.meta.url);
const FETCH_TIMEOUT_MS = 120_000;
const RUN_TIMEOUT_MS = 20 * 60_000;
const baseFetch = globalThis.fetch;
globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  baseFetch(input, init?.signal ? init : { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })) as typeof fetch;

async function main(): Promise<void> {
  await load("../../src/migrate.js").migrate();
  const config = load("../../src/config_store.js");
  await config.refresh(true);
  if (!config.get("client").agent.enabled) { await load("../../src/database.js").pool.end(); return; }
  const watchdog = setTimeout(() => {
    console.error(`google-ads-daily: run exceeded ${RUN_TIMEOUT_MS / 60000} min — exiting`);
    process.exit(1);
  }, RUN_TIMEOUT_MS);
  watchdog.unref();
  const result = await runAdsAgent();
  console.log(result.report);
  await destroyDb();
  if (result.infrastructure || result.status === "failed") {
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
