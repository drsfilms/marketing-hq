// Every outside call of the app. They all go through the shared Monid client (packages/client, copied from
// shared/web by app.mjs), carry an idempotency key and a spending limit, and return what they really cost.
//
// A step names its endpoints cheapest first. The next one is asked only when one is down, gone, too slow or answers
// something unusable, so a dead endpoint does not stop a job.
import { Budget, CallError, runFirst, type Route } from "@app/client";

export { Budget };

// maxCost is the price from Monid's inspect (2026-12-29) plus a small margin. Monid refuses a dearer call for free.
const linkedin = (endpoint: string, body: Record<string, unknown>, sources: Array<[route: string | null, maxCost: number]>, pick: Route["pick"]): Route[] =>
  sources.map(([route, maxCost]) => ({
    provider: "anyapi", endpoint, maxCost, pick, label: route || "auto",
    // Without a route AnyAPI uses its cheapest working source, up to max_cost_usd.
    body: { ...body, ...(route ? { route } : { max_cost_usd: maxCost }) },
  }));

const answered = (o: any, what: string): never => {
  throw new Error(`answered without ${what}: ${JSON.stringify(o)?.slice(0, 200)}`);
};
/** A changed answer must fail, not look like a post without engagement. */
const items = (o: any) => (Array.isArray(o?.data?.items) ? o.data : answered(o, "data.items"));
const actors = (o: any) => {
  const { items: list } = items(o);
  return !list.length || list.some((i: any) => i?.actor?.id && i.actor.linkedinUrl) ? o.data : answered(list[0], "the actor's id and URL");
};

export const STEPS = {
  reactions: (url: string, limit: number) => linkedin("/linkedin.post_reactions", { url, limit }, [["fetchin", 0.003], ["harvestapi", 0.005]], actors),
  comments: (url: string, limit: number) => linkedin("/linkedin.post_comments", { url, limit }, [["fetchin", 0.0027], ["backchannel", 0.0027], ["harvestapi", 0.005]], actors),
  // The cheap sources may not know a profile by its member id, so their "not found" is checked with a better one.
  profile: (url: string) => linkedin("/linkedin.profile", { url }, [[null, 0.002], ["harvestapi", 0.005], ["apify", 0.005]],
    (o) => (o?.found === false ? null : o?.data?.firstName ? o.data : answered(o, "data.firstName")))
    .map((r, i) => (i ? r : { ...r, weakMiss: true })),
  posts: (body: Record<string, unknown>) => linkedin("/linkedin.profile_posts_full", body, [["fetchin", 0.005], ["harvestapi", 0.007]], items),
  anymailfinder: (body: Record<string, unknown>): Route[] => [{ provider: "anymailfinder", endpoint: "/find-email/person", body, maxCost: 0.022 }],
  datalegion: (body: Record<string, unknown>): Route[] => [{ provider: "datalegion", endpoint: "/person/work-email", body, maxCost: 0.0115, pick: (o) => (Array.isArray(o?.matches) ? o.matches[0]?.person ?? null : answered(o, "matches")) }],
  apollo: (query: Record<string, unknown>): Route[] => [{ provider: "apollo", endpoint: "/people/match", query, maxCost: 0.03 }],
  hunter: (query: Record<string, unknown>): Route[] => [{ provider: "hunterio", endpoint: "/email-finder", query, maxCost: 0.027, pick: (o) => o?.data ?? null }],
  // → "ok", "catch_all", "unknown", "invalid" or "disposable"
  verify: (email: string): Route<string>[] => [
    { provider: "anymailfinder", endpoint: "/verify-email", body: { email }, maxCost: 0.0045, pick: (o) => word(o?.email_status, { valid: "ok", risky: "unknown", invalid: "invalid" }) },
    { provider: "hunterio", endpoint: "/email-verifier", query: { email }, maxCost: 0.015, pick: (o) => word(o?.data?.status, { valid: "ok", accept_all: "catch_all", unknown: "unknown", webmail: "unknown", invalid: "invalid", disposable: "disposable" }) },
  ],
};
const word = (status: string, words: Record<string, string>): string => words[status] || answered(status, "a known status");

// US dollars, for the estimates in the UI. The spend that is recorded comes from Monid's own cost of each run.
export const RATES = {
  post: 0.0048,      // one call for reactions, one for comments
  profile: 0.0015,
  email: 0.02,       // Anymail Finder's price for an email it finds and checks; a miss is free
};

/** The most a scrape may cost when the user names no limit. Covers the usual case with room for the dearer endpoints. */
export const defaultLimit = (people: number): number => Math.round((0.02 + 0.04 * people) * 100) / 100;

// A call takes about 30 s at Monid, so people are looked up side by side.
export const WIDTH = 10;

export class ToolTransientError extends Error {
  /** No other provider can help: no money, no key, or the spending limit is reached. */
  fatal: boolean;
  constructor(message: string, fatal = false) {
    super(message);
    this.name = "ToolTransientError";
    this.fatal = fatal;
  }
}

/** Adds up what a step spent, also when the step fails half-way. `budget` is the limit of the whole job. */
export interface Spend { usd: number; budget?: Budget }

/** The provider answered "no such person". A timeout, an empty wallet or a failed run is not that. */
export const confirmedMiss = (e: unknown): boolean => e instanceof CallError && e.providerStatus === 404;

/**
 * Returns the answer, or null for a confirmed miss. Anything else throws, so the lookup stays unfinished and a retry
 * of the job can do it again.
 */
export async function tool(routes: Route[], key: string, spend: Spend): Promise<any> {
  try {
    const r = await runFirst(routes, { key, budget: spend.budget });
    spend.usd += r.usd;
    return r.output ?? null;
  } catch (e) {
    if (e instanceof CallError) spend.usd += e.usd;
    if (confirmedMiss(e)) return null;
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    throw new ToolTransientError(message, e instanceof CallError && e.fatal);
  }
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
