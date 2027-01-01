import type { Budget } from "./index.js";
export type CopyKind = "post" | "article" | "blog" | "page" | "email" | "ad" | "script";
export interface Finding { id: string; level: "block" | "fix" | "look"; why: string; line: number; quote: string }
/** Model lists for `ask`: GPT writes, another family reads. */
export const WRITER: string[];
export const READER: string[];
/** The writing rules as text for a system prompt. Without a kind: the ones for every text. */
export function rules(kind?: CopyKind): string;
/** Stock phrases, leftovers and blanks in a text. */
export function check(text: string): Finding[];
/** `ask` for text that people will read. `pick` names the texts in the answer. */
export function askCopy(options: {
  kind: CopyKind;
  pick?: (data: any, text: string) => unknown[];
  /** Ids of findings the caller mends by itself, such as "dash". */
  skip?: string[];
  system?: string;
  prompt: string | Array<Record<string, unknown>>;
  model?: string | string[];
  maxTokens?: number;
  json?: boolean;
  budget?: Budget;
}): Promise<{ text: string; data: any; usd: number; model: string; found: Finding[] }>;
