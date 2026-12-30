import { createRequire } from "node:module";
const load = createRequire(import.meta.url);
const { ai } = load("../../../src/platforms.js");
export const paid = load("../../../src/paid.js");

export async function chat(messages: unknown[], tools?: unknown[]) {
  return paid.chat({ model:tools ? ai.BEST : ai.FAST, messages, max_tokens:4000,
    ...(tools ? { tools } : { response_format:{ type:"json_object" } }) });
}
