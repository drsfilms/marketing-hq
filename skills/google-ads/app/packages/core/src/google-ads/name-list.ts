const MAX_TERM_TOKENS = 4;

// Short instructions can look like names.
const INSTRUCTION_MARKER = /^(do|don'?t|never|avoid|please)\b/i;

class NameListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NameListError";
  }
}

function isNameShaped(row: string): boolean {
  const trimmed = row.trim();
  if (!trimmed) return false;
  if (INSTRUCTION_MARKER.test(trimmed)) return false;
  return trimmed.split(/\s+/).length <= MAX_TERM_TOKENS;
}

const warned = new Set<string>();

export function assertNameList(terms: string[], label: string): string[] {
  const instruction = terms.find((row) => INSTRUCTION_MARKER.test(row));
  if (instruction) {
    throw new NameListError(
      `${label} entry reads like an instruction, not a name: "${instruction}"`,
    );
  }
  const prose = terms.find((row) => row.split(/\s+/).length > MAX_TERM_TOKENS);
  if (prose) {
    throw new NameListError(
      `${label} entry is longer than ${MAX_TERM_TOKENS} words — each entry must be a name, not a sentence: "${prose}"`,
    );
  }
  return terms;
}

export type DroppedNameList = { label: string; entries: string[] };

export type NameListKeep = { kept: string[]; dropped: string[] };

export function keepNameShaped(terms: string[], label: string): NameListKeep {
  const cleaned = terms.map((row) => row.trim()).filter(Boolean);
  const kept = cleaned.filter((row) => isNameShaped(row));
  const dropped = cleaned.filter((row) => !isNameShaped(row));
  if (dropped.length) {
    const key = `${label}:${dropped.join("|")}`;
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(`${label}: ignoring non-name entries: ${dropped.join(", ")}`);
    }
  }
  return { kept, dropped };
}

export function formatDroppedNameListNote(
  drops: DroppedNameList[],
): string | null {
  if (!drops.length) return null;
  const parts = drops.map(
    (row) =>
      `${row.label} (${row.entries.map((entry) => `"${entry}"`).join(", ")})`,
  );
  return `Ignored entries that are not names — ${parts.join("; ")}. The model still checks for brands. Fix the list in Settings.`;
}

export function appendDroppedNameListNote(
  report: string,
  drops: DroppedNameList[],
): string {
  const note = formatDroppedNameListNote(drops);
  return note ? `${report}\n\n${note}` : report;
}
