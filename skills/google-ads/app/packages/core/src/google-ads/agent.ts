import { z } from "zod";
import { propose } from "./changes";
import { localDay } from "./dates";
import { getServingHealth } from "./health";
import { changes, read } from "./inputs";
import { listKeywords } from "./keywords";
import { memoryGet, memorySet } from "./memory";
import { classifyTerms, complete } from "./model";
import { appendDroppedNameListNote } from "./name-list";
import { overview } from "./overview";
import { buildInstructions } from "./prompt";
import { messageOf, withRun, type Run } from "./runs";
import { getScoreboard, listSearchTerms } from "./scoreboard";
import { loadClient } from "./settings";
import { sync } from "./sync";
import type { LoadedClientConfig } from "./types";

const schemas = { ...read, ...changes };
type Tool = keyof typeof schemas;
const descriptions: Record<Tool, string> = {
  memory_get: "Read all standing notes or just the keys requested.",
  memory_set: "Replace one standing note with the full text.",
  get_scoreboard: "Get numbers from the last sync. Start with 7 and 30 days by campaign.",
  list_search_terms: "Find waste and converting terms.",
  list_keywords: "List keywords and negatives. Shared lists are read-only.",
  get_serving_health: "Compare recent impressions with the baseline.",
  classify_terms: "Check search intent. A null answer means skip the decision.",
  add_negative: "Block a term on Testing at campaign level, or EXACT on a Winners group. Never block its target.",
  remove_negative: "Remove one negative by its resource name.",
  promote_search_term: "Add a Testing EXACT negative, a Winners group, EXACT keyword and responsive ad after the brand check.",
  pause_ad_group: "Pause an enabled Winners group. Keep at least one.",
  rebalance_budgets: "Set both daily amounts within the step and total cap. Any increase waits for a person.",
};
const tools = (Object.keys(schemas) as Tool[]).map((name) => {
  const { $schema, ...parameters } = z.toJSONSchema(schemas[name], { target: "draft-7" });
  return { type: "function", function: { name, description: descriptions[name], parameters } };
});

async function execute(run: Run, s: LoadedClientConfig, name: Tool, args: unknown) {
  switch (name) {
    case "memory_get": return { items: await memoryGet(s.client_key, read[name].parse(args).keys) };
    case "memory_set": {
      const { key, value } = read[name].parse(args);
      return memorySet(s.client_key, key, value);
    }
    case "get_scoreboard": {
      const { windows, groupBy } = read[name].parse(args);
      return getScoreboard(s, windows, groupBy);
    }
    case "list_search_terms": return { terms: await listSearchTerms(s, read[name].parse(args)) };
    case "list_keywords": {
      const { campaign, kind } = read[name].parse(args);
      return listKeywords(s, campaign, kind);
    }
    case "get_serving_health": read[name].parse(args); return getServingHealth(s);
    case "classify_terms": return { verdicts: await classifyTerms(s, read[name].parse(args).terms, run.budget) };
    default: return propose(run, s, name, args);
  }
}

const callSchema = z.object({
  id: z.string().min(1).max(256), type: z.literal("function"),
  function: z.object({ name: z.string().max(100), arguments: z.string().max(32000) }),
});

async function loop(run: Run, s: LoadedClientConfig) {
  const { missing, sync } = await overview(s);
  if (missing.length) throw new Error("URGENT — " + missing.join(" "));
  const messages: object[] = [
    { role: "system", content: buildInstructions(s) },
    { role: "user", content: JSON.stringify({ date: localDay(sync.account.timeZone), currency: sync.account.currency,
      campaigns: s.campaigns, product: s.product_one_liner, name: s.display_name, context: s.relevance.product_context }) },
  ];
  for (let step = 0; step < 24; step++) {
    const { message, model } = await complete(s, run.budget, messages, tools);
    const calls = z.array(callSchema).max(24).parse(message.tool_calls ?? []);
    const content = typeof message.content === "string" ? message.content : "";
    await run.emit(model, content || `${calls.length} tool calls`);
    if (!calls.length) return content.trim() || "No report produced.";
    messages.push({ role: "assistant", content: content || null, tool_calls: calls });
    for (const call of calls) {
      const { name, arguments: raw } = call.function;
      let output: string;
      try {
        if (!Object.hasOwn(schemas, name)) throw new Error("Unknown tool.");
        output = JSON.stringify(await execute(run, s, name as Tool, JSON.parse(raw)));
      } catch (error) {
        if ((error as { code?: string }).code === "BUDGET") throw error;
        output = "Tool error. " + messageOf(error);
      }
      if (output.length > 12000) output = output.slice(0, 12000) + " … partial result";
      await run.emit(name, raw + "\n" + output);
      messages.push({ role: "tool", tool_call_id: call.id, content: output });
    }
  }
  throw new Error("Stopped after 24 steps.");
}

export async function reviewAccount(daily: boolean, onStart?: (id: number) => void) {
  if (daily && !(await loadClient()).daily) return;
  return withRun({ kind: daily ? "daily" : "agent", onStart }, async (run) => {
    const s = await loadClient();
    try {
      if (daily) {
        if (!s.daily) return { report: "Daily review is off." };
        await sync(s, run);
      }
      return { report: appendDroppedNameListNote(await loop(run, s), s.nameListDrops) };
    } catch (e) {
      throw new Error(appendDroppedNameListNote(messageOf(e), s.nameListDrops));
    }
  });
}
