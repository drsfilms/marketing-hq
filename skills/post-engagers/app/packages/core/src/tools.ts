// Every outside call of the app. They all go through the shared Monid client (packages/client, copied from
// shared/web by app.mjs), carry an idempotency key and a spending limit, and return what they really cost.
import { run, CallError } from "@app/client";

interface Tool { provider: string; endpoint: string; maxCost: number; route?: string }

// maxCost is the price from Monid's inspect (2026-12-29) plus a small margin. Monid refuses a dearer call for free.
// One AnyAPI source everywhere: its member ids and URLs have to match from one step to the next.
const ROUTE = "harvestapi";
export const TOOLS = {
  reactions: { provider: "anyapi", endpoint: "/linkedin.post_reactions", route: ROUTE, maxCost: 0.005 },
  comments: { provider: "anyapi", endpoint: "/linkedin.post_comments", route: ROUTE, maxCost: 0.005 },
  profile: { provider: "anyapi", endpoint: "/linkedin.profile", route: ROUTE, maxCost: 0.005 },
  profilePosts: { provider: "anyapi", endpoint: "/linkedin.profile_posts_full", route: ROUTE, maxCost: 0.007 },
  anymailfinder: { provider: "anymailfinder", endpoint: "/find-email/person", maxCost: 0.022 },
  hunter: { provider: "hunterio", endpoint: "/email-finder", maxCost: 0.027 },
  apollo: { provider: "apollo", endpoint: "/people/match", maxCost: 0.03 },
  verify: { provider: "hunterio", endpoint: "/email-verifier", maxCost: 0.015 },
} satisfies Record<string, Tool>;

// US dollars, for the estimates in the UI. The spend that is recorded comes from Monid's own cost of each run.
export const RATES = {
  post: 0.0077,      // one call for reactions, one for comments
  profile: 0.004,
  email: 0.032,      // anymailfinder's price for an email it finds, plus the check; a miss is free
};

// A call takes about 30 s at Monid, so people are looked up side by side.
export const WIDTH = 10;

export class ToolTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolTransientError";
  }
}

/** Adds up what a step spent, also when the step fails half-way. */
export interface Spend { usd: number }

/** The provider answered "no such person". A timeout, an empty wallet or a failed run is not that. */
export const confirmedMiss = (e: unknown): boolean => e instanceof CallError && e.providerStatus === 404;

/**
 * Returns the answer without its `data` envelope, or null for a confirmed miss. Anything else throws, so the lookup
 * stays unfinished and a retry of the job can do it again.
 */
export async function tool(t: Tool, input: { body?: Record<string, unknown>; query?: Record<string, unknown> }, key: string, spend: Spend): Promise<any> {
  const body = t.route ? { ...input.body, route: t.route } : input.body;
  try {
    const r = await run(t.provider, t.endpoint, { ...input, ...(body && { body }), maxCost: t.maxCost, key, attempts: 2 });
    spend.usd += r.usd;
    return r.output?.data ?? r.output ?? null;
  } catch (e) {
    if (e instanceof CallError) spend.usd += e.usd;
    if (confirmedMiss(e)) return null;
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    console.warn(`${t.provider}${t.endpoint}: ${message}`);
    throw new ToolTransientError(message);
  }
}

/** The list in an answer. A changed shape must fail the job, not look like a post without engagement. */
export function itemsOf(answer: any, t: Tool): any[] {
  if (Array.isArray(answer?.items)) return answer.items;
  throw new Error(`${t.provider}${t.endpoint} answered without data.items: ${JSON.stringify(answer)?.slice(0, 200)}`);
}

// Run fn over items with at most n in flight. After a failure no new item starts, and the ones already running
// finish first, so their results and their cost are not lost.
export async function pool<T>(items: T[], n: number, fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  let error: unknown;
  const lane = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        await fn(items[i], i);
      } catch (e) {
        if (!failed) error = e;
        failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
  if (failed) throw error;
}
