// Every outside call of the app goes through the shared client (packages/client, copied from shared/web by app.mjs):
// Monid for data, Cloudflare AI Gateway for language models. Each call has an idempotency key, a backup where there is
// one, and counts against the spending limit of its cell. Prices are US dollars.
import { BEST, FAST } from "@app/client";

export { Budget, CallError, llm, lookup, runFirst, type Route } from "@app/client";

export const MODELS = [
  { id: FAST[0]!, name: "Claude Haiku 5.5 (fast, cheap)" },
  { id: BEST[0]!, name: "Claude Sonnet 5.6 (best)" },
];
export const DEFAULT_MODEL = MODELS[0]!.id;

/** The chosen model, then the ones to ask when it is unavailable. */
export function modelsFor(id?: string): string[] {
  const chosen = id || DEFAULT_MODEL;
  return [chosen, ...(chosen === BEST[0] ? BEST : FAST).filter((m) => m !== chosen)];
}

export async function lanes<T>(items: T[], n: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async () => { while (next < items.length) { const i = next++; await fn(items[i] as T, i); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
}
