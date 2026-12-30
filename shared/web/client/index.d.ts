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

export function http(url: string, options: {
  method?: string; body?: Record<string, unknown> | URLSearchParams; headers?: Record<string, string>; key?: string; tries?: number; who: string;
  hints?: Record<number, string>; until?: number; unanswered?: () => void;
}): Promise<any>;

export interface Endpoint {
  provider: string; endpoint: string; description?: string; summary?: string; categories?: string[]; notes?: string[]; input?: any;
  price?: { type: string; amount?: { value: number; currency: string }; [more: string]: any };
}
/** Search Monid's catalog. Free. */
export function discover(query: string): Promise<Endpoint[]>;
/** One endpoint's description, price and input schema. Free. */
export function inspect(provider: string, endpoint: string): Promise<Endpoint>;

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
  /** Sends the request itself, for a provider that is not on Monid. */
  send?: (options: { timeout: number }) => Promise<{ output: any; usd: number; runId?: string }>;
  /** An error that matches is a content refusal: no other route is asked. */
  refused?: RegExp | { test(message: string): boolean };
}
/** Asks the routes in order until one answers. */
export function runFirst<T = any>(
  routes: Route<T>[],
  options?: { key?: string; budget?: Budget; timeout?: number },
): Promise<{ output: T; usd: number; runId: string; route: Route<T> }>;
/** `runFirst`, with "no such person or company" given back as `output: null`. */
export function lookup<T = any>(
  routes: Route<T>[],
  options?: { key?: string; budget?: Budget; timeout?: number },
): Promise<{ output: T | null; usd: number; runId?: string; route?: Route<T> }>;
export function forgetHealth(): void;

/** Model lists for `llm`: the first one is asked, the others are its backups. */
export const FAST: string[];
export const BEST: string[];
export function llm(
  body: Record<string, unknown> & { model: string | string[] },
  options?: { api?: "chat/completions" | "messages" | "responses"; gateway?: string; budget?: Budget },
): Promise<any & { usd: number; model: string }>;
/** A system text and a prompt in, text (or parsed JSON) out. */
export function ask(options: {
  system?: string;
  prompt: string | Array<Record<string, unknown>>;
  model?: string | string[];
  maxTokens?: number;
  json?: boolean;
  budget?: Budget;
}): Promise<{ text: string; data: any; usd: number; model: string }>;
/** Models that watch a video with its sound. */
export const WATCH: string[];
/** `ask` with videos, sound and images: `media` holds files (together under 14 MB) or YouTube links. */
export function watch(options: {
  system?: string;
  prompt: string;
  media: Array<{ data: Uint8Array; type: string } | { youtube: string; seconds?: number }>;
  model?: string | string[];
  maxTokens?: number;
  json?: boolean;
  budget?: Budget;
}): Promise<{ text: string; data: any; usd: number; model: string }>;
/** Dollars for a model's `usage`. */
export function priceOf(model: string, usage?: Record<string, any>): number;
export function overBudget(budget: Budget): CallError;
export function parseJson(text: string): any;
