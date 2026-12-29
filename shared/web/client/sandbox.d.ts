import type { Budget } from "./index.js";
/** Are there sandboxes here? Only on Cloudflare and under `app.mjs dev`. */
export function available(): boolean;
/** Start a sandbox, or find the one of this name that is still up. */
export function open(name: string, options?: {
  minutes?: number;
  size?: "lite" | "basic" | "standard-1" | "standard-2" | "standard-3" | "standard-4";
  /** The app's stored files, at http://files.internal/<key>. */
  files?: boolean;
}): Promise<{ fresh: boolean }>;
/** Run a bash command. `timeout` in seconds; exit code 124 means it ran out. */
export function exec(name: string, command: string, options?: { env?: Record<string, string>; cwd?: string; timeout?: number }): Promise<{ exit: number; stdout: string; stderr: string }>;
export function write(name: string, path: string, data: string | Uint8Array): Promise<void>;
export function read(name: string, path: string): Promise<Buffer | null>;
export function close(name: string): Promise<void>;
/** Answers a coding agent's own model request through AI Gateway, within the budget. */
export function relay(
  request: { api: "messages" | "responses"; body: string; headers?: HeadersInit },
  options?: { budget?: Budget; onCost?: (usd: number, model: string) => void },
): Promise<Response>;
