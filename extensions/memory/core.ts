import { createHash } from "node:crypto";
import path from "node:path";
import type { Result } from "../shared/result.ts";

export const MAX_CLAIM_LENGTH = 500;
export const MAX_BODY_LENGTH = 4000;
export const MAX_ANCHORS_LENGTH = 2000;
export const MAX_TRIGGER_LENGTH = 200;
export const MAX_REASON_LENGTH = 500;
export const MAX_HANDOFF_CHARS = 2000;
export const RECALL_MIN_CONFIDENCE = 0.3;
export const DEFAULT_RECALL_LIMIT = 5;
export const RRF_K = 60;
export const STALE_DEFAULT_DAYS = 90;
export const AUTO_LINK_MIN_SHARED_KEYWORDS = 2;
export const CHECKUP_DEFAULT_HOURS = 24;
export const SEMANTIC_FLOOR = 0.74;
export const SEMANTIC_CEIL = 0.9;
export const QUERY_EMBED_PREFIX = "query: ";
export const PASSAGE_EMBED_PREFIX = "passage: ";

export const NODE_STATUSES = ["active", "superseded", "archived"] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

export const REDLINE_LEVELS = ["block", "warn"] as const;
export type RedlineLevel = (typeof REDLINE_LEVELS)[number];

export type Redline = {
  triggerPattern: string;
  tools: string[];
  correctAction: string;
  level: RedlineLevel;
  violations: number;
  lastViolatedAt: string | null;
};

export type MemoryNode = {
  id: number;
  claim: string;
  body: string;
  keywords: string;
  anchors: string;
  status: NodeStatus;
  provisional: number;
  baseHash: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  useCount: number;
  pinned: boolean;
  pinReason: string;
  redline: Redline | null;
  correctionCount: number;
  hookOptOut: boolean;
};

export type NodeContent = {
  claim: string;
  keywords: string;
  body: string;
  anchors: string;
};

export type Checked<T> = Result<T>;

export function isNodeStatus(value: unknown): value is NodeStatus {
  return (
    typeof value === "string" &&
    (NODE_STATUSES as readonly string[]).includes(value)
  );
}

export function normalizeClaim(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export function validateClaim(raw: string): Checked<string> {
  const normalized = normalizeClaim(raw);
  if (!normalized) {
    return { ok: false, message: "claim must not be empty" };
  }
  const chars = [...normalized];
  if (chars.length < 4) {
    return { ok: false, message: "claim is too short" };
  }
  if (!/[\p{L}\p{N}]/u.test(normalized)) {
    return { ok: false, message: "claim must contain letters or numbers" };
  }
  if (chars.length > MAX_CLAIM_LENGTH) {
    return {
      ok: false,
      message: `claim exceeds ${MAX_CLAIM_LENGTH} characters (${chars.length})`,
    };
  }
  if (/[?？]$/.test(normalized)) {
    return {
      ok: false,
      message: "claim must be a declarative proposition, not a question",
    };
  }
  return { ok: true, value: normalized };
}

export function validateBody(raw: string | undefined): Checked<string> {
  if (raw === undefined) return { ok: true, value: "" };
  if ([...raw].length > MAX_BODY_LENGTH) {
    return {
      ok: false,
      message: `body exceeds ${MAX_BODY_LENGTH} characters (${[...raw].length})`,
    };
  }
  return { ok: true, value: raw };
}

export function parseKeywords(raw: string | string[] | undefined): string[] {
  const source = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  const parts = source.flatMap((value) => value.split(/[\s,，、]+/));
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of parts) {
    const term = part.trim().toLowerCase();
    if (!term || seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
  }
  return terms;
}

export function validateKeywords(
  raw: string | string[] | undefined,
): Checked<string> {
  const terms = parseKeywords(raw);
  if (terms.length === 0) {
    return { ok: false, message: "keywords must contain at least one term" };
  }
  if (terms.length > 32) {
    return { ok: false, message: "keywords exceeds 32 terms" };
  }
  const tooLong = terms.find((term) => [...term].length > 64);
  if (tooLong) {
    return { ok: false, message: `keyword too long: ${tooLong}` };
  }
  return { ok: true, value: terms.join(" ") };
}

export type ParsedHook = {
  tools: string[];
  pattern: string;
};

export function parseHookTrigger(raw: string): Checked<ParsedHook> {
  const trimmed = raw.trim();
  const separator = trimmed.indexOf(":");
  if (separator <= 0 || separator === trimmed.length - 1) {
    return { ok: false, message: 'hook must look like "tool[,tool]:regex"' };
  }
  const tools = trimmed
    .slice(0, separator)
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);
  if (tools.length === 0) {
    return { ok: false, message: "hook must name at least one tool" };
  }
  const invalidTool = tools.find((tool) => !/^[\w.*-]+$/.test(tool));
  if (invalidTool) {
    return { ok: false, message: `invalid tool name in hook: ${invalidTool}` };
  }
  const pattern = trimmed.slice(separator + 1);
  try {
    new RegExp(pattern);
  } catch (error) {
    return {
      ok: false,
      message: `invalid hook regex: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return { ok: true, value: { tools, pattern } };
}

export function validateAnchors(raw: string | undefined): Checked<string> {
  if (raw === undefined) return { ok: true, value: "" };
  if ([...raw].length > MAX_ANCHORS_LENGTH) {
    return {
      ok: false,
      message: `anchors exceeds ${MAX_ANCHORS_LENGTH} characters`,
    };
  }
  return { ok: true, value: raw };
}

export function validateOptionalText(
  label: string,
  raw: string | undefined,
): Checked<string> {
  if (raw === undefined) return { ok: true, value: "" };
  if ([...raw].length > MAX_REASON_LENGTH) {
    return {
      ok: false,
      message: `${label} exceeds ${MAX_REASON_LENGTH} characters`,
    };
  }
  return { ok: true, value: raw };
}

export function validateProvisional(
  value: number | undefined,
): Checked<number> {
  if (value === undefined) return { ok: true, value: 0 };
  if (!Number.isInteger(value) || value < 0 || value > 2) {
    return { ok: false, message: "provisional must be 0, 1 or 2" };
  }
  return { ok: true, value };
}

export function snapshotNodeContent(
  content: NodeContent & { status: NodeStatus; provisional: number },
): string {
  return JSON.stringify({
    claim: normalizeClaim(content.claim),
    keywords: content.keywords,
    body: content.body,
    anchors: content.anchors,
    status: content.status,
    provisional: content.provisional,
  });
}

export function computeBaseHash(content: NodeContent): string {
  const canonical = JSON.stringify([
    normalizeClaim(content.claim),
    content.keywords,
    content.body,
    content.anchors,
  ]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

const CJK_RUN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "not",
  "but",
  "you",
  "your",
  "what",
  "when",
  "where",
  "which",
  "how",
  "why",
  "who",
  "does",
  "did",
  "in",
  "on",
  "at",
  "to",
  "of",
  "or",
  "by",
  "as",
  "be",
  "if",
  "so",
  "do",
  "up",
  "an",
  "is",
  "it",
  "its",
  "my",
  "me",
  "us",
  "our",
  "no",
  "all",
  "any",
  "each",
  "more",
  "most",
  "some",
  "such",
  "only",
  "own",
  "same",
  "too",
  "very",
  "can",
  "could",
  "should",
  "would",
  "about",
]);

function stem(word: string): string {
  if (!/^[a-z]+$/.test(word) || word.length <= 4) return word;
  if (word.endsWith("ing")) return word.slice(0, -3);
  if (word.endsWith("ed")) return word.slice(0, -2);
  if (/(?:s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const run of lower.match(CJK_RUN) ?? []) {
    const chars = [...run];
    if (chars.length === 1) {
      tokens.add(chars[0]);
      continue;
    }
    for (let i = 0; i + 1 < chars.length; i += 1) {
      tokens.add(chars[i] + chars[i + 1]);
    }
  }
  const words = lower.replace(CJK_RUN, " ");
  for (const word of words.split(/[^\p{L}\p{N}_]+/u)) {
    if ([...word].length < 2 || STOPWORDS.has(word)) continue;
    tokens.add(stem(word));
  }
  return tokens;
}

export type RecallCandidate = Pick<
  MemoryNode,
  "claim" | "keywords" | "anchors" | "status" | "useCount" | "pinned"
> & { id: number };

export type MemoryEdge = {
  src: number;
  dst: number;
  rel: string;
  weight: number;
};

type NodeTokens = {
  keyword: Set<string>;
  claim: Set<string>;
  anchor: Set<string>;
};

function tokenFields(node: RecallCandidate): NodeTokens {
  const keyword = new Set<string>();
  for (const term of parseKeywords(node.keywords)) {
    keyword.add(term);
    for (const token of tokenize(term)) keyword.add(token);
  }
  return {
    keyword,
    claim: tokenize(node.claim),
    anchor: tokenize(node.anchors),
  };
}

const GRAPH_HOPS = 2;
const GRAPH_DECAY = 0.5;
const SUPERSEDED_WEIGHT = 0.4;

export type ScoredMemory<T extends RecallCandidate> = T & {
  score: number;
  confidence: number;
};

export type RecallOptions = {
  semantic?: ReadonlyMap<number, number>;
  excludeIds?: ReadonlySet<number>;
  minConfidence?: number;
};

export function rankMemories<T extends RecallCandidate>(
  nodes: T[],
  edges: MemoryEdge[],
  query: string,
  limit: number,
  options: RecallOptions = {},
): ScoredMemory<T>[] {
  if (nodes.length === 0) return [];
  const queryTokens = tokenize(query);
  const semanticMap = options.semantic;
  if (queryTokens.size === 0 && (!semanticMap || semanticMap.size === 0)) {
    return [];
  }

  const fields = new Map<number, NodeTokens>();
  for (const node of nodes) fields.set(node.id, tokenFields(node));

  const idf = new Map<string, number>();
  for (const token of queryTokens) {
    let df = 0;
    for (const field of fields.values()) {
      if (
        field.keyword.has(token) ||
        field.claim.has(token) ||
        field.anchor.has(token)
      ) {
        df += 1;
      }
    }
    idf.set(token, Math.log((nodes.length + 1) / (df + 1)) + 1);
  }
  const maxWeight = [...queryTokens].reduce(
    (sum, token) => sum + 2 * (idf.get(token) ?? 1),
    0,
  );

  const lexical = new Map<number, number>();
  for (const node of nodes) {
    const field = fields.get(node.id);
    if (!field) continue;
    let matched = 0;
    for (const token of queryTokens) {
      const weight = idf.get(token) ?? 1;
      if (field.keyword.has(token)) matched += 2 * weight;
      else if (field.claim.has(token)) matched += weight;
      else if (field.anchor.has(token)) matched += 0.5 * weight;
    }
    let score = maxWeight > 0 ? matched / maxWeight : 0;
    if (node.status === "superseded") score *= SUPERSEDED_WEIGHT;
    lexical.set(node.id, score);
  }

  let activation = new Map<number, number>(lexical);
  for (let hop = 0; hop < GRAPH_HOPS; hop += 1) {
    const next = new Map(activation);
    for (const edge of edges) {
      if (!fields.has(edge.src) || !fields.has(edge.dst)) continue;
      const factor = GRAPH_DECAY * (edge.weight > 0 ? edge.weight : 1);
      const fromSrc = activation.get(edge.src) ?? 0;
      if (fromSrc > 0) {
        next.set(edge.dst, Math.max(next.get(edge.dst) ?? 0, fromSrc * factor));
      }
      const fromDst = activation.get(edge.dst) ?? 0;
      if (fromDst > 0) {
        next.set(edge.src, Math.max(next.get(edge.src) ?? 0, fromDst * factor));
      }
    }
    activation = next;
  }
  const graph = new Map<number, number>();
  for (const node of nodes) {
    const value = activation.get(node.id) ?? 0;
    graph.set(
      node.id,
      node.status === "superseded" ? value * SUPERSEDED_WEIGHT : value,
    );
  }

  const semantic = new Map<number, number>();
  if (semanticMap) {
    for (const node of nodes) {
      const cos = semanticMap.get(node.id);
      if (cos === undefined) continue;
      const conf = semanticConfidence(cos);
      if (conf <= 0) continue;
      semantic.set(
        node.id,
        node.status === "superseded" ? conf * SUPERSEDED_WEIGHT : conf,
      );
    }
  }

  const relevant = nodes.filter(
    (node) =>
      (lexical.get(node.id) ?? 0) > 0 ||
      (graph.get(node.id) ?? 0) > 0 ||
      (semantic.get(node.id) ?? 0) > 0,
  );
  if (relevant.length === 0) return [];

  const usage = (node: T): number =>
    (node.pinned ? 1 : 0) + Math.min(1, node.useCount / 10);
  const byLex = relevant
    .filter((node) => (lexical.get(node.id) ?? 0) > 0)
    .sort(
      (a, b) =>
        (lexical.get(b.id) ?? 0) - (lexical.get(a.id) ?? 0) ||
        usage(b) - usage(a) ||
        a.id - b.id,
    );
  const byGraph = relevant
    .filter((node) => (graph.get(node.id) ?? 0) > 0)
    .sort(
      (a, b) =>
        (graph.get(b.id) ?? 0) - (graph.get(a.id) ?? 0) ||
        usage(b) - usage(a) ||
        a.id - b.id,
    );
  const bySemantic = relevant
    .filter((node) => (semantic.get(node.id) ?? 0) > 0)
    .sort(
      (a, b) =>
        (semantic.get(b.id) ?? 0) - (semantic.get(a.id) ?? 0) ||
        usage(b) - usage(a) ||
        a.id - b.id,
    );
  const byUsage = [...relevant].sort(
    (a, b) => usage(b) - usage(a) || a.id - b.id,
  );

  const lists: T[][] = [byLex, byGraph, byUsage];
  if (bySemantic.length > 0) lists.push(bySemantic);

  const activeLists = lists.filter((list) => list.length > 0);
  const rrf = new Map<number, number>();
  for (const list of activeLists) {
    list.forEach((node, index) => {
      rrf.set(node.id, (rrf.get(node.id) ?? 0) + 1 / (RRF_K + index + 1));
    });
  }
  const maxRrf = activeLists.length / (RRF_K + 1);

  const scored: ScoredMemory<T>[] = relevant.map((node) => {
    const confidence = Math.max(
      lexical.get(node.id) ?? 0,
      graph.get(node.id) ?? 0,
      semantic.get(node.id) ?? 0,
    );
    return {
      ...node,
      score: Math.round(((rrf.get(node.id) ?? 0) / maxRrf) * 1000) / 1000,
      confidence: Math.round(confidence * 1000) / 1000,
    };
  });
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.confidence - a.confidence ||
      b.useCount - a.useCount ||
      a.id - b.id,
  );
  const filtered = scored.filter(
    (item) =>
      !(options.excludeIds?.has(item.id) ?? false) &&
      (options.minConfidence === undefined ||
        item.confidence >= options.minConfidence),
  );
  return filtered.slice(0, Math.max(0, limit));
}

export type ConflictPair = {
  a: number;
  b: number;
  similarity: number;
};

export function findConflictPairs(
  nodes: Array<Pick<MemoryNode, "id" | "claim" | "status">>,
  threshold = 0.6,
): ConflictPair[] {
  const active = nodes
    .filter((node) => node.status === "active")
    .map((node) => ({
      id: node.id,
      claim: normalizeClaim(node.claim).toLowerCase(),
      tokens: tokenize(node.claim),
    }));
  const postings = new Map<string, number[]>();
  active.forEach((node, index) => {
    for (const token of node.tokens) {
      const list = postings.get(token);
      if (list) list.push(index);
      else postings.set(token, [index]);
    }
  });
  const intersections = new Map<string, number>();
  for (const list of postings.values()) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const key = `${list[i]}:${list[j]}`;
        intersections.set(key, (intersections.get(key) ?? 0) + 1);
      }
    }
  }
  const pairs: ConflictPair[] = [];
  for (const [key, intersection] of intersections) {
    const [iText, jText] = key.split(":");
    const a = active[Number(iText)];
    const b = active[Number(jText)];
    if (!a || !b) continue;
    if (a.claim === b.claim) continue;
    if (a.tokens.size === 0 || b.tokens.size === 0) continue;
    const union = a.tokens.size + b.tokens.size - intersection;
    const similarity = union > 0 ? intersection / union : 0;
    if (similarity < threshold) continue;
    const [first, second] = a.id < b.id ? [a, b] : [b, a];
    pairs.push({
      a: first.id,
      b: second.id,
      similarity: Math.round(similarity * 100) / 100,
    });
  }
  pairs.sort((a, b) => a.a - b.a || a.b - b.b);
  return pairs;
}

function serializeToolInput(input: unknown): string {
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

const REGEX_CACHE_LIMIT = 200;
const regexCache = new Map<string, RegExp | null>();

function compiledPattern(pattern: string): RegExp | null {
  if (regexCache.has(pattern)) return regexCache.get(pattern) ?? null;
  let compiled: RegExp | null = null;
  try {
    compiled = new RegExp(pattern, "i");
  } catch {
    compiled = null;
  }
  if (regexCache.size >= REGEX_CACHE_LIMIT) regexCache.clear();
  regexCache.set(pattern, compiled);
  return compiled;
}

export function redlineMatches(
  pattern: string,
  toolName: string,
  input: unknown,
): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  const haystack = `${toolName} ${serializeToolInput(input)}`;
  const compiled = compiledPattern(trimmed);
  if (compiled) return compiled.test(haystack);
  return haystack.toLowerCase().includes(trimmed.toLowerCase());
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

export type MemoryMessageBlock = {
  handoff?: string;
  hits?: Array<{ id: number; claim: string; anchors: string }>;
  checkup?: string;
};

export function formatMemoryMessage(block: MemoryMessageBlock): string {
  const parts: string[] = [];
  if (block.handoff) {
    parts.push(`<memory-handoff>\n${block.handoff}\n</memory-handoff>`);
  }
  if (block.hits && block.hits.length > 0) {
    const lines = block.hits.map((hit) => {
      const anchor = hit.anchors ? ` (verify: ${hit.anchors})` : "";
      return `- #${hit.id} ${hit.claim}${anchor}`;
    });
    parts.push(
      `<memory-recall>\nRelevant memory for this prompt:\n${lines.join("\n")}\n</memory-recall>`,
    );
  }
  if (block.checkup) {
    parts.push(`<memory-checkup>\n${block.checkup}\n</memory-checkup>`);
  }
  return parts.join("\n\n");
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      texts.push((block as { text: string }).text);
    }
  }
  return texts.join("\n");
}

export function truncateText(
  text: string,
  max: number,
  collapseWhitespace = false,
): string {
  const value = collapseWhitespace ? text.replace(/\s+/g, " ").trim() : text;
  const chars = [...value];
  if (chars.length <= max) return value;
  return `${chars.slice(0, max - 1).join("")}…`;
}

export function buildHandoffNote(messages: unknown[]): string {
  const requests: string[] = [];
  const conclusions: string[] = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const message = raw as { role?: unknown; content?: unknown };
    const text = extractText(message.content);
    if (!text.trim()) continue;
    if (message.role === "user") {
      requests.push(truncateText(text, 240, true));
    } else if (message.role === "assistant") {
      conclusions.push(truncateText(text, 360, true));
    }
  }
  const recentRequests = requests.slice(-3);
  const recentConclusions = conclusions.slice(-3);
  if (recentRequests.length === 0 && recentConclusions.length === 0) {
    return "";
  }
  const lines = ["# Handoff"];
  if (recentRequests.length > 0) {
    lines.push("Recent user requests:");
    for (const item of recentRequests) lines.push(`- ${item}`);
  }
  if (recentConclusions.length > 0) {
    lines.push("Recent assistant conclusions:");
    for (const item of recentConclusions) lines.push(`- ${item}`);
  }
  return truncateText(lines.join("\n"), MAX_HANDOFF_CHARS, true);
}

export function resolveMemoryDir(
  env: Record<string, string | undefined>,
  homedir: string,
): string {
  const override = env.PI_MEMORY_DIR?.trim();
  if (override) return override;
  return path.join(homedir, ".pi", "agent", "memory");
}

export function isMemoryDisabled(
  env: Record<string, string | undefined>,
): boolean {
  const value = env.PI_MEMORY_DISABLED?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

export function parseMainWorktree(porcelain: string): string | null {
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.startsWith("worktree ")) continue;
    const value = line.slice("worktree ".length).trim();
    return value.length > 0 ? value : null;
  }
  return null;
}

export function resolveCheckupHours(
  env: Record<string, string | undefined>,
): number {
  const raw = env.PI_MEMORY_CHECKUP_HOURS?.trim();
  if (!raw) return CHECKUP_DEFAULT_HOURS;
  const lower = raw.toLowerCase();
  if (lower === "0" || lower === "off" || lower === "false") return 0;
  const hours = Number(raw);
  return Number.isFinite(hours) && hours > 0 ? hours : CHECKUP_DEFAULT_HOURS;
}

export function isAutoArbitrateEnabled(
  env: Record<string, string | undefined>,
): boolean {
  const value = env.PI_MEMORY_AUTO_ARBITRATE?.trim().toLowerCase();
  return !(
    value === "0" ||
    value === "false" ||
    value === "no" ||
    value === "off"
  );
}

export type ConflictCandidateNode = Pick<
  MemoryNode,
  "id" | "provisional" | "pinned" | "useCount"
>;

export function pickConflictWinner<T extends ConflictCandidateNode>(
  a: T,
  b: T,
): T | undefined {
  const key = (node: T): number[] => [
    node.provisional === 2 ? 0 : 1,
    node.pinned ? 1 : 0,
    node.useCount,
  ];
  const ka = key(a);
  const kb = key(b);
  for (let index = 0; index < ka.length; index += 1) {
    if (ka[index] !== kb[index]) {
      return (ka[index] ?? 0) > (kb[index] ?? 0) ? a : b;
    }
  }
  return undefined;
}

export type VectorEntry = {
  nodeId: number;
  vec: Float32Array;
};

export function normalizeVector(vec: Float32Array): Float32Array {
  let sum = 0;
  for (const value of vec) sum += value * value;
  const norm = Math.sqrt(sum);
  const out = new Float32Array(vec.length);
  if (!Number.isFinite(norm) || norm === 0) {
    out.set(vec);
    return out;
  }
  for (let index = 0; index < vec.length; index += 1) {
    out[index] = (vec[index] ?? 0) / norm;
  }
  return out;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const va = a[index] ?? 0;
    const vb = b[index] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function semanticConfidence(cosine: number): number {
  if (!Number.isFinite(cosine)) return 0;
  const scaled = (cosine - SEMANTIC_FLOOR) / (SEMANTIC_CEIL - SEMANTIC_FLOOR);
  return Math.min(1, Math.max(0, scaled));
}

export function semanticScores(
  queryVec: Float32Array,
  entries: Iterable<VectorEntry>,
): Map<number, number> {
  const scores = new Map<number, number>();
  for (const entry of entries) {
    const cosine = cosineSimilarity(queryVec, entry.vec);
    if (cosine > SEMANTIC_FLOOR) {
      scores.set(entry.nodeId, Math.round(cosine * 1000) / 1000);
    }
  }
  return scores;
}

export function embeddingTextForQuery(query: string): string {
  return `${QUERY_EMBED_PREFIX}${query.trim()}`;
}

export function embeddingTextForNode(
  node: Pick<MemoryNode, "claim" | "keywords" | "anchors">,
): string {
  const parts = [`${PASSAGE_EMBED_PREFIX}${node.claim.trim()}`];
  if (node.keywords.trim()) parts.push(node.keywords.trim());
  if (node.anchors.trim()) parts.push(node.anchors.trim());
  return parts.join("\n");
}

export function resolveEmbedderModelRoot(
  env: Record<string, string | undefined>,
  homedir: string,
): string {
  const override = env.PI_MEMORY_MODEL_DIR?.trim();
  if (override) return override;
  return path.join(resolveMemoryDir(env, homedir), "models");
}

export const EMBED_QUERY_TIMEOUT_MS = 200;

export function resolveEmbedTimeoutMs(
  env: Record<string, string | undefined>,
): number {
  const raw = env.PI_MEMORY_EMBED_TIMEOUT_MS?.trim();
  if (!raw) return EMBED_QUERY_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : EMBED_QUERY_TIMEOUT_MS;
}

export const SEMANTIC_DUP_HINT_COS = 0.96;
export const SEMANTIC_CONFLICT_COS = 0.95;

export type SemanticNeighbor = {
  nodeId: number;
  cosine: number;
};

export function findSemanticNeighbors(
  nodeVec: Float32Array,
  entries: Iterable<VectorEntry>,
  options: {
    excludeId?: number;
    minCosine?: number;
    limit?: number;
  } = {},
): SemanticNeighbor[] {
  const minCosine = options.minCosine ?? SEMANTIC_DUP_HINT_COS;
  const limit = options.limit ?? 2;
  const normalizedQuery = normalizeVector(nodeVec);
  const neighbors: SemanticNeighbor[] = [];
  for (const entry of entries) {
    if (entry.nodeId === options.excludeId) continue;
    const cosine = dotNormalized(normalizedQuery, normalizeVector(entry.vec));
    if (cosine < minCosine) continue;
    neighbors.push({
      nodeId: entry.nodeId,
      cosine: Math.round(cosine * 1000) / 1000,
    });
  }
  neighbors.sort((a, b) => b.cosine - a.cosine || a.nodeId - b.nodeId);
  return neighbors.slice(0, Math.max(0, limit));
}

export function findSemanticPairs(
  entries: Iterable<VectorEntry>,
  threshold = SEMANTIC_CONFLICT_COS,
): ConflictPair[] {
  const list = [...entries].map((entry) => ({
    nodeId: entry.nodeId,
    vec: normalizeVector(entry.vec),
  }));
  const pairs: ConflictPair[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    if (!a) continue;
    for (let j = i + 1; j < list.length; j += 1) {
      const b = list[j];
      if (!b) continue;
      const cosine = dotNormalized(a.vec, b.vec);
      if (cosine < threshold) continue;
      const [first, second] =
        a.nodeId < b.nodeId ? [a.nodeId, b.nodeId] : [b.nodeId, a.nodeId];
      pairs.push({
        a: first,
        b: second,
        similarity: Math.round(cosine * 1000) / 1000,
      });
    }
  }
  return pairs;
}

function dotNormalized(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += (a[index] ?? 0) * (b[index] ?? 0);
  }
  return dot;
}

export type EmbeddingStatus = {
  model: string;
  ready: boolean;
  active: number;
  embedded: number;
  pending: number;
};

export type RecallStats = {
  total: number;
  withHits: number;
  touched: number;
};

export const PROVISIONAL_AGED_DEFAULT_DAYS = 7;
export const PROVISIONAL_ARCHIVE_DEFAULT_DAYS = 30;
export const PROVISIONAL_ESCALATE_USE_COUNT = 2;
export const PROVISIONAL_DOCTOR_BATCH = 5;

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
  const lower = raw.toLowerCase();
  if (lower === "0" || lower === "off" || lower === "false") return 0;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : PROVISIONAL_ARCHIVE_DEFAULT_DAYS;
}

export function isProvisionalAutoArchiveEnabled(
  env: Record<string, string | undefined>,
): boolean {
  const value = env.PI_MEMORY_PROVISIONAL_AUTO_ARCHIVE?.trim().toLowerCase();
  if (value === "0" || value === "false" || value === "no" || value === "off") {
    return false;
  }
  return resolveProvisionalArchiveDays(env) > 0;
}
