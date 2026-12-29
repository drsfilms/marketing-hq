import type { Route } from "./index.js";

/** Two-letter codes, "us" and "en" when left out. */
export interface Market { country?: string; language?: string }
export function market(country?: string): { location: number; gl: string };

/**
 * A report in DataForSEO's own field names. `partial` names the backup that answered: its list holds the first rows only, and
 * some fields are missing.
 */
export type Report = Record<string, any> & { items?: any[]; total_count?: number; partial?: string };

export function rankedKeywords(o: Market & { domain: string; limit?: number; offset?: number }): Route<Report>[];
export function domainOverview(o: Market & { domain: string }): Route<Report>[];
export function searchCompetitors(o: Market & { domain: string; limit?: number }): Route<Report>[];
export function topPages(o: Market & { domain: string; limit?: number }): Route<Report>[];
export function keywordIdeas(o: Market & { keyword: string; limit?: number }): Route<Report>[];
export function keywordSuggestions(o: Market & { keyword: string; limit?: number }): Route<Report>[];
export function relatedKeywords(o: Market & { keyword: string; limit?: number; depth?: number }): Route<Report>[];
export function keywordMetrics(o: Market & { keywords: string[] }): Route<Report>[];
export function keywordCompetitors(o: Market & { keywords: string[]; limit?: number }): Route<Report>[];

export function backlinkSummary(target: string): Route<Report>[];
export function backlinks(o: { target: string; limit?: number; dofollow?: boolean; all?: boolean }): Route<Report>[];
export function referringDomains(o: { target: string; limit?: number }): Route<Report>[];
export function anchors(o: { target: string; limit?: number }): Route<Report>[];
export function linkedPages(o: { target: string; limit?: number }): Route<Report>[];
export function backlinkHistory(o: { target: string; since: string }): Route<Report>[];
export function newAndLost(o: { target: string; since: string }): Route<Report>[];
export function sharedLinks(o: { targets: string[]; except?: string[]; limit?: number }): Route<Report>[];
export function referringCounts(targets: string[]): Route<Report>[];

export function technologies(domain: string): Route<Report>[];
export function lighthouse(url: string, o?: { mobile?: boolean }): Route<Report>[];

/** Dear: $0.10 a call and more. `target` is a domain or a keyword. */
export function aiMentions(o: Market & { target: string; platform: "google" | "chat_gpt"; limit?: number }): Route<Report>[];
export function aiMentionTotals(o: Market & { target: string }): Route<Report>[];
export function aiMentionPages(o: Market & { target: string; limit?: number }): Route<Report>[];

export interface Citation { url: string; title: string }
export interface SearchPage {
  organic: Array<{ position: number; title: string; url: string; domain: string; snippet: string; date: string | null }>;
  questions: string[];
  related: string[];
  aio: { text: string; citations: Citation[] } | null;
  features: string[];
}
export function searchPage(o: Market & { q: string; page?: number; location?: string }): Route<SearchPage>[];
export function aiOverview(o: Market & { q: string }): Route<{ text: string; citations: Citation[] }>[];
export function autocomplete(o: Market & { q: string }): Route<string[]>[];
export interface MapPlace {
  title: string; placeId?: string; cid?: string; lat?: number; lng?: number; address?: string; rating?: number; reviews?: number; type?: string; website?: string;
}
export function mapsNear(o: Market & { q: string; lat?: number; lng?: number; zoom?: number }): Route<MapPlace[]>[];

export type AssistantId = "chatgpt" | "perplexity" | "gemini" | "claude" | "aio" | "aimode" | "copilot";
/** `usd` is about what one answer costs. */
export const ASSISTANTS: Array<{ id: AssistantId; name: string; usd: number }>;
export interface AssistantAnswer { text: string; citations: Citation[]; queries?: string[]; model?: string }
export function askAssistant(id: AssistantId, prompt: string, m?: Market): Route<AssistantAnswer>[];
/** The bare model over its API with web search on, to compare with its public app. */
export function askModel(maker: "openai" | "google", prompt: string, m?: Market): Route<AssistantAnswer>[];
