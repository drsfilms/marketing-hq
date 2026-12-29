import { getDb } from "../db/index";

// Playbooks: what each step of an article is told, edited on the page. The defaults are here; rows in seo_playbooks replace
// them. Keep them tight: they are in every prompt, so every word is paid for on every article.

const MAX_CHARS = 8_000;

export const PLAYBOOK_STAGES = [
  { key: "research", label: "Research" },
  { key: "outline", label: "Outline" },
  { key: "draft", label: "Draft" },
  { key: "edit", label: "Edit" },
  { key: "factcheck", label: "Fact-check" },
] as const;

export type PlaybookStage = (typeof PLAYBOOK_STAGES)[number]["key"];

export const DEFAULT_PLAYBOOKS: Record<PlaybookStage, string> = {
  research: `- Treat the top organic results as the bar: their titles and snippets show the angle Google rewards for this query.
- People-also-ask questions are section candidates.
- Note every statistic, date, price, or named product you see — the fact-check stage will only allow claims traceable to this material.`,
  outline: `- 5-8 H2 sections. The first section must directly answer the core query before any background or context.
- If the keyword implies comparison ("best", "vs", "alternatives"), include exactly one comparison or list section.
- Never outline an "introduction" or "conclusion" section — the first H2 starts the substance.
- Points under each section are claims the draft must make; make them specific, not "discuss X".`,
  draft: `- Follow the outline exactly; do not add or drop sections.
- Write for skimmers: short paragraphs, concrete numbers over adjectives, lists where the outline has parallel points.
- First sentence of every section must say something a skim reader values — no "When it comes to X, ..." openers.`,
  edit: `- Cut 15-25% of the words. Delete filler, keep claims.
- Kill formulaic phrases: "in today's world", "it's important to note", "look no further", "game-changer".
- Every sentence must survive the "so what" test for the target audience — if a section doesn't help them decide or do something, rewrite it until it does.`,
  factcheck: `- Only statistics, dates, prices, rankings, and named-product capabilities count as factual claims — opinions and general advice do not.
- A claim passes if it is traceable to the research material. Anything else: soften it to general language ("pricing varies") or delete it.
- Never add citations, footnotes, or links. Never invent a source ("studies show"). Give the reason for every change.`,
};

export type Playbooks = Record<PlaybookStage, string>;

function isStage(value: string): value is PlaybookStage {
  return PLAYBOOK_STAGES.some((stage) => stage.key === value);
}

/** The saved texts, and the defaults for the steps that have none. */
export async function loadPlaybooks(): Promise<Playbooks> {
  const saved = await getDb().selectFrom("seo_playbooks").select(["stage", "content"]).execute();
  return withDefaults(Object.fromEntries(saved.map((row) => [row.stage, row.content])));
}

export function withDefaults(texts: Partial<Record<string, unknown>>): Playbooks {
  return Object.fromEntries(PLAYBOOK_STAGES.map(({ key }) => {
    const text = texts[key];
    return [key, typeof text === "string" && text.trim() ? text.slice(0, MAX_CHARS) : DEFAULT_PLAYBOOKS[key]];
  })) as Playbooks;
}

export async function savePlaybook(stage: string, content: unknown): Promise<void> {
  if (!isStage(stage)) throw new Error(`There is no step "${stage}".`);
  if (typeof content !== "string" || !content.trim()) throw new Error("The text is empty.");
  if (content.length > MAX_CHARS) throw new Error(`The text is too long (at most ${MAX_CHARS} characters).`);
  await getDb().insertInto("seo_playbooks").values({ stage, content }).onConflict((oc) => oc.column("stage").doUpdateSet({ content, updated_at: new Date() })).execute();
}

/** Back to the default. */
export async function resetPlaybook(stage: string): Promise<void> {
  if (!isStage(stage)) throw new Error(`There is no step "${stage}".`);
  await getDb().deleteFrom("seo_playbooks").where("stage", "=", stage).execute();
}
