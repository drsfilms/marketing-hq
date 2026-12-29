export const timing: { second: number };

export class CallError extends Error {
  retry: boolean;
  code?: string;
  runId?: string;
  providerStatus?: number;
  usd: number;
  /** No other endpoint can help: no valid key, no money, or the spending limit is reached. */
  fatal: boolean;
  constructor(message: string, info?: Partial<Pick<CallError, "retry" | "code" | "runId" | "providerStatus" | "usd" | "fatal">>);
}

export interface RunOptions {
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
  path?: Record<string, unknown>;
  /** US dollars. Monid refuses the call, free of charge, when its estimate is higher. */
  maxCost: number;
  key?: string;
  attempts?: number;
  timeout?: number;
}
export function run(provider: string, endpoint: string, options: RunOptions): Promise<{ output: any; usd: number; runId: string }>;

/** What one job may spend, in US dollars. */
export class Budget {
  limit: number;
  usd: number;
  held: number;
  constructor(limit?: number);
  fits(usd: number): boolean;
}

export interface Route<T = any> {
  provider: string;
  endpoint: string;
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
  path?: Record<string, unknown>;
  maxCost: number;
  /** Turns the provider's answer into the shape the app uses. Throws when it cannot. */
  pick?: (output: any) => T;
  /** Tells two routes of one endpoint apart. */
  label?: string;
  /** Do not trust a "not found" of this route: ask the next one. */
  weakMiss?: boolean;
  timeout?: number;
}
/** Asks the routes in order until one answers. */
export function runFirst<T = any>(
  routes: Route<T>[],
  options?: { key?: string; budget?: Budget; timeout?: number },
): Promise<{ output: T; usd: number; runId: string; route: Route<T> }>;
export function forgetHealth(): void;

export function llm(
  body: Record<string, unknown>,
  options?: { api?: "chat/completions" | "messages" | "responses"; gateway?: string; fallback?: string[] },
): Promise<any>;
