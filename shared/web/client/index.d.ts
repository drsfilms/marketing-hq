export const timing: { second: number };

export class CallError extends Error {
  retry: boolean;
  code?: string;
  runId?: string;
  providerStatus?: number;
  usd: number;
  constructor(message: string, info?: Partial<Pick<CallError, "retry" | "code" | "runId" | "providerStatus" | "usd">>);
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

export function llm(
  body: Record<string, unknown>,
  options?: { api?: "chat/completions" | "messages" | "responses"; gateway?: string },
): Promise<any>;
