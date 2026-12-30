import { createRequire } from "node:module";
import { parseDashboardConfig, parseClientConfig, type LoadedClientConfig } from "./types";
const load = createRequire(import.meta.url);
const google = load("../../../src/google.js");

export function dashboardConfig():LoadedClientConfig {
  return parseDashboardConfig(load("../../../src/config_store.js").clientConfig());
}
export function loadClientConfig(): LoadedClientConfig {
  return parseClientConfig(load("../../../src/config_store.js").clientConfig());
}
export async function adsReady(): Promise<void> { await google.ready(); }
export function adsCredentials(): { mode:string } | null {
  return google.configured() ? { mode:"credentials" } : null;
}
