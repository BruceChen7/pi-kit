export const DEFAULT_RECALL_LIMIT = 2;
const RECALL_QUERY_MAX_CHARS = 400;
export const CHECKUP_DEFAULT_HOURS = 24;
export const PROVISIONAL_AGED_DEFAULT_DAYS = 7;
export const PROVISIONAL_ARCHIVE_DEFAULT_DAYS = 30;

const OFF_VALUES = new Set(["0", "false", "no", "off"]);

function isOffWord(value: string | undefined): boolean {
  return value !== undefined && OFF_VALUES.has(value.trim().toLowerCase());
}

export function isMemoryDisabled(
  env: Record<string, string | undefined>,
): boolean {
  const value = env.PI_MEMORY_DISABLED?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

export function resolveCheckupHours(
  env: Record<string, string | undefined>,
): number {
  const raw = env.PI_MEMORY_CHECKUP_HOURS?.trim();
  if (!raw) return CHECKUP_DEFAULT_HOURS;
  if (isOffWord(raw)) return 0;
  const hours = Number(raw);
  return Number.isFinite(hours) && hours > 0 ? hours : CHECKUP_DEFAULT_HOURS;
}

export function isAutoArbitrateEnabled(
  env: Record<string, string | undefined>,
): boolean {
  return !isOffWord(env.PI_MEMORY_AUTO_ARBITRATE);
}

export function resolveProvisionalAgedDays(
  env: Record<string, string | undefined>,
): number {
  const raw = env.PI_MEMORY_PROVISIONAL_AGED_DAYS?.trim();
  if (!raw) return PROVISIONAL_AGED_DEFAULT_DAYS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : PROVISIONAL_AGED_DEFAULT_DAYS;
}

export function resolveProvisionalArchiveDays(
  env: Record<string, string | undefined>,
): number {
  const raw = env.PI_MEMORY_PROVISIONAL_ARCHIVE_DAYS?.trim();
  if (!raw) return PROVISIONAL_ARCHIVE_DEFAULT_DAYS;
  if (isOffWord(raw)) return 0;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : PROVISIONAL_ARCHIVE_DEFAULT_DAYS;
}

export function isProvisionalAutoArchiveEnabled(
  env: Record<string, string | undefined>,
): boolean {
  if (isOffWord(env.PI_MEMORY_PROVISIONAL_AUTO_ARCHIVE)) return false;
  return resolveProvisionalArchiveDays(env) > 0;
}

export function formatMemorySection(): string {
  return [
    "Persistent memory is shared across sessions through the memory_* tools.",
    "At wake or before acting on an established rule or past decision, call memory_hot for pinned rules and recent memories, and memory_query for anything relevant.",
    "Call memory_section to read a claim's full body, base_hash, edges and history before relying on or editing it.",
    "Save durable, falsifiable conclusions (rules, decisions, root causes) with memory_upsert; do not store raw conversation or tool output.",
    "memory_touch records that a memory shaped a decision; red lines marked in memory are enforced on tool calls.",
  ].join("\n");
}

export function formatMemoryMessage(block: {
  handoff?: string;
  hits?: Array<{ id: number; claim: string; anchors: string }>;
  checkup?: string;
}): string {
  const parts: string[] = [];
  if (block.handoff)
    parts.push(`<memory-handoff>\n${block.handoff}\n</memory-handoff>`);
  if (block.hits && block.hits.length > 0) {
    const lines = block.hits.map((hit) => {
      const anchor = hit.anchors ? ` (verify: ${hit.anchors})` : "";
      return `- #${hit.id} ${hit.claim}${anchor}`;
    });
    parts.push(
      `<memory-recall>\nRelevant memory for this prompt:\n${lines.join("\n")}\nIf one of these memories shaped your decision or answer, call memory_touch for that id; skimming does not count.\n</memory-recall>`,
    );
  }
  if (block.checkup)
    parts.push(`<memory-checkup>\n${block.checkup}\n</memory-checkup>`);
  return parts.join("\n\n");
}

export function recallQueryOf(prompt: string): string {
  const normalized = prompt
    .replace(/<skill\b[^>]*>[\s\S]*?<\/skill>/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(normalized);
  if (chars.length <= RECALL_QUERY_MAX_CHARS) return normalized;
  return chars.slice(0, RECALL_QUERY_MAX_CHARS).join("").trim();
}

export function normalizeClaimText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}
