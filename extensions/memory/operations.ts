import type { StructuredPayload } from "../shared/structured-result.ts";
import {
  AUTO_LINK_MIN_SHARED_KEYWORDS,
  buildHandoffNote,
  DEFAULT_RECALL_LIMIT,
  type EmbeddingStatus,
  embeddingTextForNode,
  embeddingTextForQuery,
  findConflictPairs,
  findSemanticNeighbors,
  findSemanticPairs,
  isNodeStatus,
  MAX_REASON_LENGTH,
  MAX_TRIGGER_LENGTH,
  type MemoryNode,
  type NodeStatus,
  normalizeVector,
  PROVISIONAL_AGED_DEFAULT_DAYS,
  PROVISIONAL_ARCHIVE_DEFAULT_DAYS,
  PROVISIONAL_DOCTOR_BATCH,
  PROVISIONAL_ESCALATE_USE_COUNT,
  parseHookTrigger,
  parseKeywords,
  pickConflictWinner,
  RECALL_MIN_CONFIDENCE,
  type RecallOptions,
  type RecallStats,
  type RedlineLevel,
  rankMemories,
  redlineMatches,
  SEMANTIC_CONFLICT_COS,
  SEMANTIC_DUP_HINT_COS,
  STALE_DEFAULT_DAYS,
  semanticScores,
  truncateText,
  validateAnchors,
  validateBody,
  validateClaim,
  validateKeywords,
  validateOptionalText,
  validateProvisional,
} from "./core.ts";
import type { TextEmbedder } from "./embedder.ts";
import { DuplicateClaimError, type MemoryStore } from "./store.ts";

export type ToolOutcome = {
  ok: boolean;
  text: string;
  data: StructuredPayload;
};

export type QueryParams = {
  query?: string;
  limit?: number;
  status?: NodeStatus | "all";
};

export type QueryOptions = {
  semantic?: ReadonlyMap<number, number>;
};

export type UpsertParams = {
  id?: number;
  base_hash?: string;
  claim?: string;
  keywords?: string | string[];
  body?: string;
  anchors?: string;
  links?: Array<{ id: number; rel?: string }> | "none";
  provisional?: number;
  status?: NodeStatus;
  pinned?: boolean;
  pin_reason?: string;
  redline?: {
    trigger?: string;
    correct_action?: string;
    level?: RedlineLevel;
  } | null;
  hook?: string;
  corrected?: string;
};

export type UpsertOptions = {
  retrievedIds?: ReadonlySet<number>;
};

export type RecallHit = MemoryNode & { score: number; confidence: number };

function fail(
  tool: string,
  message: string,
  extra: Record<string, string | number | boolean | null> = {},
): ToolOutcome {
  return {
    ok: false,
    text: `⚠️ ${message}`,
    data: { tool, ok: false, error: message, ...extra },
  };
}

function clampLimit(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(value)));
}

function renderHit(hit: RecallHit): string {
  const flags = [
    `score ${hit.score}`,
    hit.pinned ? "pinned" : "",
    hit.provisional === 2 ? "⚠️provisional" : "",
    hit.status !== "active" ? hit.status : "",
    hit.useCount > 0 ? `used ${hit.useCount}x` : "",
  ].filter(Boolean);
  const extras = [
    hit.keywords ? `keywords: ${hit.keywords}` : "",
    hit.anchors ? `verify: ${hit.anchors}` : "",
  ].filter(Boolean);
  const suffix = extras.length > 0 ? ` (${extras.join("; ")})` : "";
  return `- #${hit.id} ${hit.claim}${suffix} [${flags.join("; ")}]`;
}

export function queryMemory(
  store: MemoryStore,
  params: QueryParams,
  options: QueryOptions = {},
): ToolOutcome {
  const query = (params.query ?? "").trim();
  if (!query) return fail("memory_query", "query must not be empty");
  const status = params.status ?? "active";
  if (status !== "all" && !isNodeStatus(status)) {
    return fail("memory_query", `unknown status: ${status}`);
  }
  const limit = clampLimit(params.limit, DEFAULT_RECALL_LIMIT, 20);
  const nodes = store.listNodes(status);
  const hits = rankMemories(nodes, store.listAllEdges(), query, limit, {
    semantic: options.semantic,
  });
  const dataHits = hits.map((hit) => ({
    id: hit.id,
    claim: hit.claim,
    keywords: hit.keywords,
    anchors: hit.anchors,
    status: hit.status,
    provisional: hit.provisional,
    pinned: hit.pinned,
    useCount: hit.useCount,
    score: hit.score,
    confidence: hit.confidence,
  }));
  if (hits.length === 0) {
    return {
      ok: true,
      text: `No memories matched "${query}" (0 hits).`,
      data: { tool: "memory_query", query, resultCount: 0, hits: [] },
    };
  }
  const text = [
    `## memory_query "${query}" (${hits.length} hits)`,
    ...hits.map(renderHit),
  ].join("\n");
  return {
    ok: true,
    text,
    data: {
      tool: "memory_query",
      query,
      resultCount: hits.length,
      hits: dataHits,
    },
  };
}

export function readSection(store: MemoryStore, id: number): ToolOutcome {
  const node = store.getNode(id);
  if (!node) return fail("memory_section", `memory #${id} not found`);
  const edges = store.listEdges(id);
  const history = store.listHistory(id, 10);
  const corrections = store.listCorrections(id);

  const lines = [
    `## memory_section #${node.id}`,
    `claim: ${node.claim}`,
    `base_hash: ${node.baseHash}`,
    `status: ${node.status}`,
    `provisional: ${node.provisional}`,
    `keywords: ${node.keywords}`,
    `anchors: ${node.anchors || "(none)"}`,
    `use_count: ${node.useCount}`,
    `correction_count: ${node.correctionCount}`,
    `created_at: ${node.createdAt}`,
    `updated_at: ${node.updatedAt}`,
    `last_used_at: ${node.lastUsedAt ?? "(never)"}`,
    `pinned: ${node.pinned ? `yes${node.pinReason ? ` (${node.pinReason})` : ""}` : "no"}`,
  ];
  if (node.redline) {
    const scope =
      node.redline.tools.length > 0
        ? ` tools=${node.redline.tools.join(",")}`
        : "";
    lines.push(
      `redline: level=${node.redline.level}${scope} trigger=/${node.redline.triggerPattern}/ correct_action=${node.redline.correctAction || "(none)"} violations=${node.redline.violations}`,
    );
  }
  lines.push("", "body:", node.body || "(empty)");
  if (edges.outgoing.length > 0) {
    lines.push("", "outgoing edges:");
    for (const edge of edges.outgoing) {
      lines.push(`- ${edge.rel} -> #${edge.nodeId} ${edge.claim}`);
    }
  }
  if (edges.incoming.length > 0) {
    lines.push("", "incoming edges:");
    for (const edge of edges.incoming) {
      lines.push(`- #${edge.nodeId} ${edge.claim} -${edge.rel}-> this`);
    }
  }
  if (corrections.length > 0) {
    lines.push("", "corrections:");
    for (const correction of corrections) {
      lines.push(`- ${correction.at} ${correction.note}`);
    }
  }
  if (history.length > 0) {
    lines.push("", "recent history:");
    for (const entry of history) {
      lines.push(`- ${entry.at} ${entry.op}`);
    }
  }

  return {
    ok: true,
    text: lines.join("\n"),
    data: {
      tool: "memory_section",
      id: node.id,
      claim: node.claim,
      body: node.body,
      base_hash: node.baseHash,
      status: node.status,
      provisional: node.provisional,
      keywords: node.keywords,
      anchors: node.anchors,
      use_count: node.useCount,
      correction_count: node.correctionCount,
      created_at: node.createdAt,
      updated_at: node.updatedAt,
      last_used_at: node.lastUsedAt,
      pinned: node.pinned,
      pin_reason: node.pinReason,
      redline: node.redline
        ? {
            trigger_pattern: node.redline.triggerPattern,
            tools: node.redline.tools,
            correct_action: node.redline.correctAction,
            level: node.redline.level,
            violations: node.redline.violations,
            last_violated_at: node.redline.lastViolatedAt,
          }
        : null,
      edges: {
        outgoing: edges.outgoing.map((edge) => ({
          id: edge.nodeId,
          claim: edge.claim,
          rel: edge.rel,
        })),
        incoming: edges.incoming.map((edge) => ({
          id: edge.nodeId,
          claim: edge.claim,
          rel: edge.rel,
        })),
      },
      corrections: corrections.map((correction) => ({
        id: correction.id,
        at: correction.at,
        note: correction.note,
      })),
      history: history.map((entry) => ({
        id: entry.id,
        at: entry.at,
        op: entry.op,
        before: entry.before === null ? null : truncateText(entry.before, 500),
        after: entry.after === null ? null : truncateText(entry.after, 500),
      })),
    },
  };
}

export function touchMemory(
  store: MemoryStore,
  id: number,
  now: Date,
): ToolOutcome {
  const touched = store.touchNode(id, now.toISOString());
  if (!touched) return fail("memory_touch", `memory #${id} not found`);
  return {
    ok: true,
    text: `Touched memory #${touched.id} (use_count: ${touched.useCount}, last_used_at: ${touched.lastUsedAt}).`,
    data: {
      tool: "memory_touch",
      ok: true,
      id: touched.id,
      use_count: touched.useCount,
      last_used_at: touched.lastUsedAt ?? "",
    },
  };
}

export function hotMemories(
  store: MemoryStore,
  limitParam?: number,
): ToolOutcome {
  const limit = clampLimit(limitParam, 10, 50);
  const nodes = store.listHot(limit);
  const dataNodes = nodes.map((node) => ({
    id: node.id,
    claim: node.claim,
    keywords: node.keywords,
    status: node.status,
    pinned: node.pinned,
    useCount: node.useCount,
    lastUsedAt: node.lastUsedAt,
  }));
  if (nodes.length === 0) {
    return {
      ok: true,
      text: "No memories stored yet.",
      data: { tool: "memory_hot", resultCount: 0, nodes: [] },
    };
  }
  const lines = [
    `## memory_hot (${nodes.length})`,
    ...nodes.map((node) => {
      const used = node.lastUsedAt
        ? `last used ${node.lastUsedAt}`
        : "never used";
      return `- #${node.id} ${node.claim} [used ${node.useCount}x; ${used}${node.pinned ? "; pinned" : ""}]`;
    }),
  ];
  return {
    ok: true,
    text: lines.join("\n"),
    data: { tool: "memory_hot", resultCount: nodes.length, nodes: dataNodes },
  };
}

type NormalizedLink = { id: number; rel: string };

function validateLinks(
  store: MemoryStore,
  links: Array<{ id: number; rel?: string }> | undefined,
  selfId?: number,
): { ok: true; value: NormalizedLink[] } | { ok: false; message: string } {
  if (!links) return { ok: true, value: [] };
  const normalized: NormalizedLink[] = [];
  for (const link of links) {
    if (!Number.isInteger(link.id) || link.id < 1) {
      return { ok: false, message: "links[].id must be a positive integer" };
    }
    if (selfId !== undefined && link.id === selfId) {
      return { ok: false, message: `memory #${selfId} cannot link to itself` };
    }
    if (!store.getNode(link.id)) {
      return { ok: false, message: `link target #${link.id} not found` };
    }
    const rel = (link.rel ?? "relates").trim() || "relates";
    normalized.push({ id: link.id, rel });
  }
  return { ok: true, value: normalized };
}

function normalizeCreateLinks(
  store: MemoryStore,
  links: UpsertParams["links"],
  retrievedIds?: ReadonlySet<number>,
): { ok: true; value: NormalizedLink[] } | { ok: false; message: string } {
  if (links === undefined) {
    return {
      ok: false,
      message:
        'links is required on create: pass ids from this turn\'s memory_query/memory_section results, or "none"',
    };
  }
  if (links === "none") return { ok: true, value: [] };
  if (links.length === 0) {
    return { ok: false, message: 'links must be "none" or a non-empty array' };
  }
  const normalized = validateLinks(store, links);
  if (!normalized.ok) return normalized;
  if (retrievedIds) {
    const missing = normalized.value.filter(
      (link) => !retrievedIds.has(link.id),
    );
    if (missing.length > 0) {
      return {
        ok: false,
        message: `link targets not retrieved this turn: ${missing
          .map((link) => `#${link.id}`)
          .join(
            ", ",
          )}; call memory_query/memory_section first or pass links="none"`,
      };
    }
  }
  return normalized;
}

type NormalizedRedline = {
  triggerPattern: string;
  tools: string[];
  correctAction: string;
  level: RedlineLevel;
};

function validateRedline(
  input: UpsertParams["redline"],
  claim: string,
  existingTools: string[] = [],
):
  | { ok: true; value: NormalizedRedline | null }
  | { ok: false; message: string } {
  if (input === undefined) return { ok: true, value: null };
  if (input === null) return { ok: true, value: null };
  const trigger = (input.trigger ?? "").trim();
  if (!trigger) {
    return { ok: false, message: "redline.trigger must not be empty" };
  }
  if ([...trigger].length > MAX_TRIGGER_LENGTH) {
    return {
      ok: false,
      message: `redline.trigger exceeds ${MAX_TRIGGER_LENGTH} characters`,
    };
  }
  try {
    new RegExp(trigger);
  } catch (error) {
    return {
      ok: false,
      message: `invalid redline.trigger regex: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const level = input.level ?? "block";
  if (level !== "block" && level !== "warn") {
    return { ok: false, message: `unknown redline level: ${level}` };
  }
  const correctAction = (input.correct_action ?? claim).trim();
  if ([...correctAction].length > MAX_REASON_LENGTH) {
    return {
      ok: false,
      message: `redline.correct_action exceeds ${MAX_REASON_LENGTH} characters`,
    };
  }
  return {
    ok: true,
    value: {
      triggerPattern: trigger,
      tools: existingTools,
      correctAction,
      level,
    },
  };
}

type HookResolution =
  | { ok: true; kind: "absent" | "none"; value: null }
  | { ok: true; kind: "hook"; value: NormalizedRedline }
  | { ok: false; message: string };

function resolveHook(
  hook: string | undefined,
  claim: string,
  existingLevel?: RedlineLevel,
): HookResolution {
  if (hook === undefined) return { ok: true, kind: "absent", value: null };
  const trimmed = hook.trim();
  if (!trimmed) return { ok: false, message: "hook must not be empty" };
  if (trimmed.toLowerCase() === "none") {
    return { ok: true, kind: "none", value: null };
  }
  const parsed = parseHookTrigger(trimmed);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  return {
    ok: true,
    kind: "hook",
    value: {
      triggerPattern: parsed.value.pattern,
      tools: parsed.value.tools,
      correctAction: claim,
      level: existingLevel ?? "warn",
    },
  };
}

function ensureAutoEdges(
  store: MemoryStore,
  id: number,
  nowIso: string,
): number {
  const current = store.getNode(id);
  if (current?.status !== "active") return 0;
  const mine = new Set(parseKeywords(current.keywords));
  const keywordIndex = store.activeKeywordIndex();
  const sharedCounts = new Map<number, number>();
  for (const term of mine) {
    for (const otherId of keywordIndex.get(term) ?? []) {
      if (otherId === id) continue;
      sharedCounts.set(otherId, (sharedCounts.get(otherId) ?? 0) + 1);
    }
  }
  const desired = new Map<string, { src: number; dst: number }>();
  for (const [otherId, shared] of sharedCounts) {
    if (shared < AUTO_LINK_MIN_SHARED_KEYWORDS) continue;
    const [src, dst] = id < otherId ? [id, otherId] : [otherId, id];
    desired.set(`${src}:${dst}`, { src, dst });
  }
  for (const edge of store.listAutoEdgesFor(id)) {
    if (desired.has(`${edge.src}:${edge.dst}`)) continue;
    store.deleteEdge(edge.src, edge.dst, "related_auto");
  }
  let added = 0;
  for (const edge of desired.values()) {
    if (
      store.addEdge(edge.src, edge.dst, "related_auto", nowIso, {
        madeBy: "engine",
        weight: 0.75,
      })
    ) {
      added += 1;
    }
  }
  return added;
}

export function upsertMemory(
  store: MemoryStore,
  params: UpsertParams,
  now: Date,
  options: UpsertOptions = {},
): ToolOutcome {
  const nowIso = now.toISOString();
  if (params.id !== undefined) {
    return updateMemory(store, params, params.id, nowIso);
  }
  return createMemory(store, params, nowIso, options.retrievedIds);
}

function createMemory(
  store: MemoryStore,
  params: UpsertParams,
  nowIso: string,
  retrievedIds?: ReadonlySet<number>,
): ToolOutcome {
  const claimCheck = validateClaim(params.claim ?? "");
  if (!claimCheck.ok) return fail("memory_upsert", claimCheck.message);
  const keywordsCheck = validateKeywords(params.keywords);
  if (!keywordsCheck.ok) return fail("memory_upsert", keywordsCheck.message);
  const provisionalCheck = validateProvisional(params.provisional);
  if (!provisionalCheck.ok)
    return fail("memory_upsert", provisionalCheck.message);
  if (params.corrected !== undefined) {
    return fail(
      "memory_upsert",
      "corrected requires updating an existing node with id + base_hash",
    );
  }
  const bodyCheck = validateBody(params.body);
  if (!bodyCheck.ok) return fail("memory_upsert", bodyCheck.message);
  const anchorsCheck = validateAnchors(params.anchors);
  if (!anchorsCheck.ok) return fail("memory_upsert", anchorsCheck.message);
  const pinReasonCheck = validateOptionalText("pin_reason", params.pin_reason);
  if (!pinReasonCheck.ok) return fail("memory_upsert", pinReasonCheck.message);
  const status = params.status ?? "active";
  if (!isNodeStatus(status)) {
    return fail("memory_upsert", `unknown status: ${status}`);
  }

  const existing = store.findNodeByClaim(claimCheck.value);
  if (existing) {
    return fail(
      "memory_upsert",
      `duplicate claim: memory #${existing.id} already records this proposition; read memory_section #${existing.id} and update with id + base_hash`,
      { existing_id: existing.id },
    );
  }

  const linksCheck = normalizeCreateLinks(store, params.links, retrievedIds);
  if (!linksCheck.ok) return fail("memory_upsert", linksCheck.message);

  const redlineCheck = validateRedline(params.redline, claimCheck.value);
  if (!redlineCheck.ok) return fail("memory_upsert", redlineCheck.message);
  const hookCheck = resolveHook(params.hook, claimCheck.value);
  if (!hookCheck.ok) return fail("memory_upsert", hookCheck.message);

  let created: { node: MemoryNode; autoLinks: number };
  try {
    created = store.withTransaction(() => {
      const node = store.createNode({
        claim: claimCheck.value,
        keywords: keywordsCheck.value,
        body: bodyCheck.value,
        anchors: anchorsCheck.value,
        status,
        provisional: provisionalCheck.value,
        now: nowIso,
      });
      for (const link of linksCheck.value) {
        store.addEdge(node.id, link.id, link.rel, nowIso);
      }
      if (params.pinned === true) {
        store.setPinned(node.id, true, pinReasonCheck.value, nowIso);
      }
      if (redlineCheck.value) {
        store.setRedline(node.id, redlineCheck.value, nowIso);
      } else if (hookCheck.kind === "hook") {
        store.setRedline(node.id, hookCheck.value, nowIso);
      } else if (hookCheck.kind === "none") {
        store.setHookOptOut(node.id, nowIso);
      }
      return {
        node,
        autoLinks: ensureAutoEdges(store, node.id, nowIso),
      };
    });
  } catch (error) {
    if (error instanceof DuplicateClaimError) {
      return fail(
        "memory_upsert",
        `duplicate claim: memory #${error.existingId} already records this proposition; read memory_section #${error.existingId} and update with id + base_hash`,
        { existing_id: error.existingId },
      );
    }
    return fail(
      "memory_upsert",
      error instanceof Error ? error.message : String(error),
    );
  }
  const { node, autoLinks } = created;

  const fresh = store.getNode(node.id) ?? node;
  const notes: string[] = [];
  if (fresh.provisional === 2) {
    notes.push(
      "补提：本条标记为临时命题(provisional=2)，确认后用 memory_section + memory_upsert(base_hash) 定稿。",
    );
  }
  if (linksCheck.value.length === 0) {
    if (autoLinks > 0) {
      notes.push(
        `补提：新建时未显式关联节点(links=none)，已按共享关键词自动关联 ${autoLinks} 个节点(related_auto)。`,
      );
    } else if (
      store.listNodes("active").some((other) => other.id !== fresh.id)
    ) {
      notes.push(
        "补提：新建时未关联已有节点(links=none)；若后续发现相关命题，用 memory_upsert(id, base_hash, links=[...]) 补边。",
      );
    }
  }
  return {
    ok: true,
    text: [
      `Created memory #${fresh.id} (base_hash: ${fresh.baseHash}).`,
      `claim: ${fresh.claim}`,
      `keywords: ${fresh.keywords}`,
      ...notes,
    ].join("\n"),
    data: {
      tool: "memory_upsert",
      ok: true,
      action: "created",
      id: fresh.id,
      base_hash: fresh.baseHash,
      claim: fresh.claim,
      keywords: fresh.keywords,
      notes,
    },
  };
}

function updateMemory(
  store: MemoryStore,
  params: UpsertParams,
  id: number,
  nowIso: string,
): ToolOutcome {
  const existing = store.getNode(id);
  if (!existing) return fail("memory_upsert", `memory #${id} not found`);
  const expectedBaseHash = params.base_hash;
  if (!expectedBaseHash) {
    return fail(
      "memory_upsert",
      "base_hash is required when updating; call memory_section first",
    );
  }
  if (expectedBaseHash !== existing.baseHash) {
    return fail(
      "memory_upsert",
      "stale base_hash: the node changed since it was read; call memory_section again and retry",
    );
  }

  let claim = existing.claim;
  if (params.claim !== undefined) {
    const claimCheck = validateClaim(params.claim);
    if (!claimCheck.ok) return fail("memory_upsert", claimCheck.message);
    claim = claimCheck.value;
  }
  let keywords = existing.keywords;
  if (params.keywords !== undefined) {
    const keywordsCheck = validateKeywords(params.keywords);
    if (!keywordsCheck.ok) return fail("memory_upsert", keywordsCheck.message);
    keywords = keywordsCheck.value;
  }
  let body = existing.body;
  if (params.body !== undefined) {
    const bodyCheck = validateBody(params.body);
    if (!bodyCheck.ok) return fail("memory_upsert", bodyCheck.message);
    body = bodyCheck.value;
  }
  let anchors = existing.anchors;
  if (params.anchors !== undefined) {
    const anchorsCheck = validateAnchors(params.anchors);
    if (!anchorsCheck.ok) return fail("memory_upsert", anchorsCheck.message);
    anchors = anchorsCheck.value;
  }
  let provisional = existing.provisional;
  if (params.provisional !== undefined) {
    const provisionalCheck = validateProvisional(params.provisional);
    if (!provisionalCheck.ok)
      return fail("memory_upsert", provisionalCheck.message);
    provisional = provisionalCheck.value;
  }
  const status = params.status ?? existing.status;
  if (!isNodeStatus(status)) {
    return fail("memory_upsert", `unknown status: ${status}`);
  }

  const duplicate = store.findNodeByClaim(claim);
  if (duplicate && duplicate.id !== id) {
    return fail(
      "memory_upsert",
      `duplicate claim: memory #${duplicate.id} already records this proposition`,
      { existing_id: duplicate.id },
    );
  }

  let correctedNote: string | undefined;
  if (params.corrected !== undefined) {
    const trimmed = params.corrected.trim();
    if (!trimmed) {
      return fail("memory_upsert", "corrected must be a non-empty string");
    }
    if ([...trimmed].length > MAX_REASON_LENGTH) {
      return fail(
        "memory_upsert",
        `corrected exceeds ${MAX_REASON_LENGTH} characters`,
      );
    }
    correctedNote = trimmed;
  }

  const linksCheck =
    params.links === "none"
      ? { ok: true as const, value: [] }
      : validateLinks(store, params.links, id);
  if (!linksCheck.ok) return fail("memory_upsert", linksCheck.message);

  const pinReasonCheck = validateOptionalText("pin_reason", params.pin_reason);
  if (!pinReasonCheck.ok) return fail("memory_upsert", pinReasonCheck.message);

  const redlineCheck = validateRedline(
    params.redline,
    claim,
    existing.redline?.tools ?? [],
  );
  if (!redlineCheck.ok) return fail("memory_upsert", redlineCheck.message);
  const hookCheck = resolveHook(params.hook, claim, existing.redline?.level);
  if (!hookCheck.ok) return fail("memory_upsert", hookCheck.message);

  let fresh: MemoryNode;
  try {
    fresh = store.withTransaction(() => {
      store.updateNode(
        id,
        {
          claim,
          keywords,
          body,
          anchors,
          status,
          provisional,
          now: nowIso,
        },
        expectedBaseHash,
      );
      for (const link of linksCheck.value) {
        store.addEdge(id, link.id, link.rel, nowIso);
      }
      if (params.pinned === true) {
        store.setPinned(
          id,
          true,
          params.pin_reason !== undefined
            ? pinReasonCheck.value
            : existing.pinReason,
          nowIso,
        );
      } else if (params.pinned === false) {
        store.setPinned(id, false, "", nowIso);
      }
      if (params.redline !== undefined) {
        store.setRedline(id, redlineCheck.value, nowIso);
      } else if (hookCheck.kind === "hook") {
        store.setRedline(id, hookCheck.value, nowIso);
      } else if (hookCheck.kind === "none") {
        store.setHookOptOut(id, nowIso);
      }
      if (correctedNote !== undefined) {
        store.recordCorrection(id, correctedNote, nowIso);
      }
      ensureAutoEdges(store, id, nowIso);
      return store.getNode(id) ?? existing;
    });
  } catch (error) {
    return fail(
      "memory_upsert",
      error instanceof Error ? error.message : String(error),
    );
  }
  const notes: string[] = [];
  if (fresh.provisional === 2) {
    notes.push(
      "补提：本条标记为临时命题(provisional=2)，确认后用 memory_section + memory_upsert(base_hash) 定稿。",
    );
  }
  if (correctedNote !== undefined) {
    const effect = fresh.redline?.triggerPattern
      ? fresh.correctionCount >= 3
        ? "匹配动作将硬拦"
        : fresh.correctionCount === 2
          ? "匹配动作前会亮出此规则"
          : "已记录，再次纠正会在动作前亮出/硬拦"
      : fresh.hookOptOut
        ? "已标记为无动作触发(hook=none)，仅留在纠错账"
        : "还没有动作触发条件";
    notes.push(`纠错账：第 ${fresh.correctionCount} 次纠正 — ${effect}。`);
    if (!fresh.redline?.triggerPattern && !fresh.hookOptOut) {
      notes.push(
        fresh.correctionCount >= 2
          ? '补提：第二次纠正需要在动作前亮出；用 memory_upsert(..., hook="tool[,tool]:regex") 提供触发，或 hook="none" 说明无动作可挂。'
          : '补提：用 memory_upsert(..., hook="tool[,tool]:regex") 关联动作触发，或 hook="none"。',
      );
    }
  }
  return {
    ok: true,
    text: [
      `Updated memory #${fresh.id} (base_hash: ${fresh.baseHash}).`,
      `claim: ${fresh.claim}`,
      `keywords: ${fresh.keywords}`,
      ...notes,
    ].join("\n"),
    data: {
      tool: "memory_upsert",
      ok: true,
      action: "updated",
      id: fresh.id,
      base_hash: fresh.baseHash,
      claim: fresh.claim,
      keywords: fresh.keywords,
      correction_count: fresh.correctionCount,
      notes,
    },
  };
}

export type ToolCallDecision =
  | { action: "block"; reason: string; redlineId: number }
  | { action: "notify"; reason: string; redlineId: number };

export function evaluateToolCall(
  store: MemoryStore,
  toolName: string,
  input: unknown,
  now: Date,
): ToolCallDecision | undefined {
  if (toolName.startsWith("memory_")) return undefined;
  const nowIso = now.toISOString();
  let notify: ToolCallDecision | undefined;
  for (const redline of store.listRedlines()) {
    if (
      redline.tools.length > 0 &&
      !redline.tools.includes("*") &&
      !redline.tools.includes(toolName)
    ) {
      continue;
    }
    if (!redlineMatches(redline.triggerPattern, toolName, input)) continue;
    store.recordViolation(redline.nodeId, nowIso);
    const action =
      redline.correctAction && redline.correctAction !== redline.claim
        ? ` — ${redline.correctAction}`
        : "";
    if (redline.level === "block" || redline.correctionCount >= 3) {
      const reason =
        redline.correctionCount >= 3
          ? `Rule #${redline.nodeId} was corrected ${redline.correctionCount} times: ${redline.claim}${action}. Blocked ${toolName}.`
          : `Red line #${redline.nodeId}: ${redline.claim}${action}. Blocked ${toolName}.`;
      return {
        action: "block",
        reason,
        redlineId: redline.nodeId,
      };
    }
    if (redline.correctionCount >= 2 && !notify) {
      notify = {
        action: "notify",
        reason: `Before using ${toolName}: rule #${redline.nodeId} was corrected ${redline.correctionCount} times: ${redline.claim}${action}.`,
        redlineId: redline.nodeId,
      };
    }
  }
  return notify;
}

type RecallOptionsWithExclude = RecallOptions & {
  limit?: number;
  excludeIds?: Set<number>;
};

export function recallForPrompt(
  store: MemoryStore,
  prompt: string,
  options: RecallOptionsWithExclude = {},
): RecallHit[] {
  const limit = clampLimit(options.limit, DEFAULT_RECALL_LIMIT, 20);
  return rankMemories(
    store.listNodes("active"),
    store.listAllEdges(),
    prompt,
    limit,
    {
      semantic: options.semantic,
      excludeIds: options.excludeIds,
      minConfidence: RECALL_MIN_CONFIDENCE,
    },
  );
}

export function recordCompactionHandoff(
  store: MemoryStore,
  sessionId: string,
  projectKey: string,
  messages: unknown[],
  now: Date,
): string {
  const summary = buildHandoffNote(messages);
  if (summary) {
    store.saveHandoff(sessionId, projectKey, summary, now.toISOString());
  }
  return summary;
}

export type DoctorParams = {
  stale_days?: number;
};

export type DoctorOptions = {
  embedding?: EmbeddingStatus;
  provisionalAgedDays?: number;
  provisionalArchiveDays?: number;
};

const DOCTOR_LIST_LIMIT = 20;

type ConflictEntry = {
  a: number;
  b: number;
  similarity: number;
  via: "lexical" | "semantic" | "both";
  a_claim: string;
  b_claim: string;
};

type ProvisionalAgedEntry = {
  node: MemoryNode;
  ageDays: number;
  escalated: boolean;
};

type ProvisionalEscalatedEntry = {
  node: MemoryNode;
  useCount: number;
};

type DoctorSnapshot = {
  activeCount: number;
  staleDays: number;
  agedDays: number;
  archiveDays: number;
  orphans: MemoryNode[];
  stale: MemoryNode[];
  provisional: MemoryNode[];
  provisionalAged: ProvisionalAgedEntry[];
  provisionalEscalated: ProvisionalEscalatedEntry[];
  oldestProvisionalAgeDays: number;
  conflicts: ConflictEntry[];
  embedding?: EmbeddingStatus;
  recall: RecallStats;
};

function collectDoctorSnapshot(
  store: MemoryStore,
  now: Date,
  params: DoctorParams,
  options: DoctorOptions,
): DoctorSnapshot {
  const nodes = store.listNodes("all");
  const edges = store.listAllEdges();
  const connected = new Set<number>();
  for (const edge of edges) {
    connected.add(edge.src);
    connected.add(edge.dst);
  }
  const requestedDays = params.stale_days;
  const staleDays =
    typeof requestedDays === "number" &&
    Number.isFinite(requestedDays) &&
    requestedDays > 0
      ? Math.trunc(requestedDays)
      : STALE_DEFAULT_DAYS;
  const cutoff = now.getTime() - staleDays * 86_400_000;
  const active = nodes.filter((node) => node.status === "active");
  const byId = new Map(nodes.map((node) => [node.id, node]));

  const orphans = active.filter(
    (node) => !connected.has(node.id) && !node.pinned,
  );
  const stale = active.filter((node) => {
    if (node.pinned) return false;
    const activity = Date.parse(node.lastUsedAt ?? node.updatedAt);
    return Number.isFinite(activity) && activity < cutoff;
  });
  const provisional = active.filter((node) => node.provisional === 2);
  const agedDays = options.provisionalAgedDays ?? PROVISIONAL_AGED_DEFAULT_DAYS;
  const archiveDays =
    options.provisionalArchiveDays ?? PROVISIONAL_ARCHIVE_DEFAULT_DAYS;
  const nowMs = now.getTime();
  const provisionalAges = new Map<number, number>();
  for (const node of provisional) {
    const updatedMs = Date.parse(node.updatedAt);
    provisionalAges.set(
      node.id,
      Number.isFinite(updatedMs)
        ? Math.max(0, Math.floor((nowMs - updatedMs) / 86_400_000))
        : 0,
    );
  }
  const provisionalAged = provisional
    .map((node) => ({
      node,
      ageDays: provisionalAges.get(node.id) ?? 0,
      escalated: node.useCount >= PROVISIONAL_ESCALATE_USE_COUNT,
    }))
    .filter((entry) => entry.ageDays >= agedDays)
    .sort((a, b) => b.ageDays - a.ageDays || a.node.id - b.node.id);
  const provisionalEscalated = provisional
    .filter((node) => node.useCount >= PROVISIONAL_ESCALATE_USE_COUNT)
    .map((node) => ({ node, useCount: node.useCount }))
    .sort((a, b) => b.useCount - a.useCount || a.node.id - b.node.id);
  const oldestProvisionalAgeDays = provisional.reduce(
    (max, node) => Math.max(max, provisionalAges.get(node.id) ?? 0),
    0,
  );

  const pairMap = new Map<
    string,
    {
      a: number;
      b: number;
      similarity: number;
      via: "lexical" | "semantic" | "both";
    }
  >();
  const pairKey = (a: number, b: number): string =>
    a < b ? `${a}:${b}` : `${b}:${a}`;
  for (const pair of findConflictPairs(active)) {
    const [a, b] = pair.a < pair.b ? [pair.a, pair.b] : [pair.b, pair.a];
    pairMap.set(pairKey(a, b), {
      a,
      b,
      similarity: pair.similarity,
      via: "lexical",
    });
  }
  const semanticModel = options.embedding?.model;
  if (semanticModel) {
    const activeIds = new Set(active.map((node) => node.id));
    const vectors = store
      .listVectors(semanticModel)
      .filter((entry) => activeIds.has(entry.nodeId));
    if (vectors.length > 1) {
      for (const pair of findSemanticPairs(vectors, SEMANTIC_CONFLICT_COS)) {
        const key = pairKey(pair.a, pair.b);
        const existing = pairMap.get(key);
        if (existing) {
          existing.via = "both";
          existing.similarity = Math.max(existing.similarity, pair.similarity);
        } else {
          pairMap.set(key, { ...pair, via: "semantic" });
        }
      }
    }
  }
  const conflicts = [...pairMap.values()].map((pair) => ({
    ...pair,
    a_claim: byId.get(pair.a)?.claim ?? "",
    b_claim: byId.get(pair.b)?.claim ?? "",
  }));

  return {
    activeCount: active.length,
    staleDays,
    agedDays,
    archiveDays,
    orphans,
    stale,
    provisional,
    provisionalAged,
    provisionalEscalated,
    oldestProvisionalAgeDays,
    conflicts,
    embedding: options.embedding,
    recall: store.recallStats(),
  };
}

export function doctorMemory(
  store: MemoryStore,
  now: Date,
  params: DoctorParams = {},
  options: DoctorOptions = {},
): ToolOutcome {
  const snapshot = collectDoctorSnapshot(store, now, params, options);
  const {
    activeCount,
    staleDays,
    agedDays,
    orphans,
    stale,
    provisional,
    provisionalAged,
    provisionalEscalated,
    conflicts,
    embedding,
    recall,
  } = snapshot;

  const lines = [
    "## memory_doctor",
    `active: ${activeCount} | orphans: ${orphans.length} | stale(>${staleDays}d): ${stale.length} | provisional: ${provisional.length} | conflicts: ${conflicts.length}`,
  ];
  if (embedding) {
    lines.push(
      `embedding: model=${embedding.model} status=${embedding.ready ? "ready" : "unavailable (lexical fallback)"} | active=${embedding.active} embedded=${embedding.embedded} pending=${embedding.pending}`,
    );
  }
  lines.push(
    `recall: logged=${recall.total} with_hits=${recall.withHits} touched=${recall.touched}`,
  );

  const addSection = (heading: string, items: string[]): void => {
    if (items.length === 0) return;
    lines.push("", heading, ...items.slice(0, DOCTOR_LIST_LIMIT));
    if (items.length > DOCTOR_LIST_LIMIT) {
      lines.push(`- …and ${items.length - DOCTOR_LIST_LIMIT} more`);
    }
  };
  addSection(
    "orphans (no edges, not pinned):",
    orphans.map((node) => `- #${node.id} ${node.claim}`),
  );
  addSection(
    `stale (unused for >${staleDays}d):`,
    stale.map(
      (node) =>
        `- #${node.id} ${node.claim} (last activity ${node.lastUsedAt ?? node.updatedAt})`,
    ),
  );
  addSection(
    "provisional (unverified, provisional=2):",
    provisional.map((node) => `- #${node.id} ${node.claim}`),
  );
  addSection(
    `provisional aged (>=${agedDays}d, oldest first, batch ${PROVISIONAL_DOCTOR_BATCH}):`,
    provisionalAged
      .slice(0, PROVISIONAL_DOCTOR_BATCH)
      .map(
        (entry) =>
          `- #${entry.node.id} ${entry.node.claim} (age ${entry.ageDays}d, used ${entry.node.useCount}x${entry.escalated ? ", escalated" : ""})`,
      ),
  );
  addSection(
    `provisional escalated (used ${PROVISIONAL_ESCALATE_USE_COUNT}x+ but still provisional=2):`,
    provisionalEscalated
      .slice(0, PROVISIONAL_DOCTOR_BATCH)
      .map(
        (entry) =>
          `- #${entry.node.id} ${entry.node.claim} (used ${entry.useCount}x)`,
      ),
  );
  addSection(
    "conflict candidates (near-duplicate claims):",
    conflicts.map(
      (pair) =>
        `- #${pair.a} vs #${pair.b} (similarity ${pair.similarity}, via ${pair.via}): ${pair.a_claim} // ${pair.b_claim}`,
    ),
  );
  if (
    orphans.length + stale.length + provisional.length + conflicts.length ===
    0
  ) {
    lines.push("", "No problems found.");
  }

  return {
    ok: true,
    text: lines.join("\n"),
    data: {
      tool: "memory_doctor",
      ok: true,
      active: activeCount,
      totals: {
        orphans: orphans.length,
        stale: stale.length,
        provisional: provisional.length,
        provisional_aged: provisionalAged.length,
        provisional_escalated: provisionalEscalated.length,
        conflicts: conflicts.length,
      },
      orphans: orphans.slice(0, DOCTOR_LIST_LIMIT).map((node) => ({
        id: node.id,
        claim: node.claim,
      })),
      stale: stale.slice(0, DOCTOR_LIST_LIMIT).map((node) => ({
        id: node.id,
        claim: node.claim,
        last_activity: node.lastUsedAt ?? node.updatedAt,
      })),
      provisional: provisional.slice(0, DOCTOR_LIST_LIMIT).map((node) => ({
        id: node.id,
        claim: node.claim,
      })),
      provisional_aged: provisionalAged
        .slice(0, PROVISIONAL_DOCTOR_BATCH)
        .map((entry) => ({
          id: entry.node.id,
          claim: entry.node.claim,
          age_days: entry.ageDays,
          use_count: entry.node.useCount,
          escalated: entry.escalated,
        })),
      provisional_escalated: provisionalEscalated
        .slice(0, PROVISIONAL_DOCTOR_BATCH)
        .map((entry) => ({
          id: entry.node.id,
          claim: entry.node.claim,
          use_count: entry.useCount,
        })),
      conflicts: conflicts.slice(0, DOCTOR_LIST_LIMIT).map((pair) => ({
        a: pair.a,
        b: pair.b,
        similarity: pair.similarity,
        via: pair.via,
      })),
      embedding: embedding
        ? {
            model: embedding.model,
            ready: embedding.ready,
            active: embedding.active,
            embedded: embedding.embedded,
            pending: embedding.pending,
          }
        : null,
      recall: {
        total: recall.total,
        with_hits: recall.withHits,
        touched: recall.touched,
      },
    },
  };
}

export type CheckupOptions = {
  autoArbitrate?: boolean;
  embedding?: EmbeddingStatus;
  autoArchiveProvisional?: boolean;
  provisionalAgedDays?: number;
  provisionalArchiveDays?: number;
};

export type AutoArbitration = {
  winnerId: number;
  loserId: number;
  similarity: number;
};

export type AutoArchiveProvisional = {
  id: number;
  claim: string;
  ageDays: number;
};

export type CheckupResult = {
  hasIssues: boolean;
  autoArbitrated: AutoArbitration[];
  autoArchivedProvisional: AutoArchiveProvisional[];
  remaining: {
    active: number;
    orphans: number;
    stale: number;
    provisional: number;
    conflicts: number;
  };
  text: string;
};

export function runCheckup(
  store: MemoryStore,
  now: Date,
  options: CheckupOptions = {},
): CheckupResult {
  const autoArbitrated: AutoArbitration[] = [];
  const autoArchivedProvisional: AutoArchiveProvisional[] = [];
  const agedDays = options.provisionalAgedDays ?? PROVISIONAL_AGED_DEFAULT_DAYS;
  const archiveDays =
    options.provisionalArchiveDays ?? PROVISIONAL_ARCHIVE_DEFAULT_DAYS;
  const shouldArchive =
    options.autoArchiveProvisional !== false && archiveDays > 0;
  const shouldArbitrate = options.autoArbitrate !== false;
  const snapshotOptions = {
    embedding: options.embedding,
    provisionalAgedDays: agedDays,
    provisionalArchiveDays: archiveDays,
  };
  const initial =
    shouldArchive || shouldArbitrate
      ? collectDoctorSnapshot(store, now, {}, snapshotOptions)
      : undefined;
  if (initial && shouldArchive) {
    for (const entry of initial.provisionalAged) {
      if (entry.ageDays < archiveDays || entry.escalated) continue;
      const archived = store.archiveProvisional(
        entry.node.id,
        entry.ageDays,
        archiveDays,
        now.toISOString(),
      );
      if (archived) {
        autoArchivedProvisional.push({
          id: entry.node.id,
          claim: entry.node.claim,
          ageDays: entry.ageDays,
        });
      }
    }
  }
  if (initial && shouldArbitrate) {
    for (const pair of initial.conflicts) {
      const a = store.getNode(pair.a);
      const b = store.getNode(pair.b);
      if (!a || !b || a.status !== "active" || b.status !== "active") {
        continue;
      }
      const winner = pickConflictWinner(a, b);
      if (!winner) continue;
      const loser = winner.id === a.id ? b : a;
      store.arbitrate(
        winner.id,
        loser.id,
        `auto checkup: near-duplicate claim (similarity ${pair.similarity})`,
        now.toISOString(),
      );
      autoArbitrated.push({
        winnerId: winner.id,
        loserId: loser.id,
        similarity: pair.similarity,
      });
    }
  }
  const finalSnapshot = collectDoctorSnapshot(store, now, {}, snapshotOptions);
  const remaining = {
    active: finalSnapshot.activeCount,
    orphans: finalSnapshot.orphans.length,
    stale: finalSnapshot.stale.length,
    provisional: finalSnapshot.provisional.length,
    conflicts: finalSnapshot.conflicts.length,
  };
  const hasRemaining =
    remaining.orphans +
      remaining.stale +
      remaining.provisional +
      remaining.conflicts >
    0;
  const lines: string[] = [];
  if (autoArbitrated.length > 0) {
    const pairs = autoArbitrated
      .map(
        (item) =>
          `#${item.winnerId} supersedes #${item.loserId} (similarity ${item.similarity})`,
      )
      .join(", ");
    lines.push(
      `Auto-arbitrated ${autoArbitrated.length} conflict(s): ${pairs}.`,
    );
  }
  if (autoArchivedProvisional.length > 0) {
    const items = autoArchivedProvisional
      .map((item) => `#${item.id} (${item.ageDays}d)`)
      .join(", ");
    lines.push(
      `Auto-archived ${autoArchivedProvisional.length} expired provisional claim(s): ${items}.`,
    );
  }
  if (hasRemaining) {
    lines.push(
      `Remaining issues: ${remaining.orphans} orphan(s), ${remaining.stale} stale, ${remaining.provisional} provisional, ${remaining.conflicts} conflict(s). Call memory_doctor for details; use memory_arbitrate for conflicts and memory_section + memory_upsert(base_hash, provisional=0) to verify provisional claims.`,
    );
  }
  if (remaining.provisional > 0) {
    const batch = finalSnapshot.provisionalAged
      .slice(0, PROVISIONAL_DOCTOR_BATCH)
      .map((entry) => `#${entry.node.id}(${entry.ageDays}d)`)
      .join(", ");
    lines.push(
      `Provisional follow-up: oldest ${finalSnapshot.oldestProvisionalAgeDays}d, ${finalSnapshot.provisionalEscalated.length} escalated (used ${PROVISIONAL_ESCALATE_USE_COUNT}x+); next batch${batch ? `: ${batch}` : " (none aged yet)"}. Call memory_section + memory_upsert(base_hash, provisional=0) to finalize.`,
    );
  }
  return {
    hasIssues:
      autoArbitrated.length > 0 ||
      autoArchivedProvisional.length > 0 ||
      hasRemaining,
    autoArbitrated,
    autoArchivedProvisional,
    remaining,
    text: lines.join("\n"),
  };
}

export type ArbitrateParams = {
  winner_id?: number;
  loser_id?: number;
  reason?: string;
};

export function arbitrateMemory(
  store: MemoryStore,
  params: ArbitrateParams,
  now: Date,
): ToolOutcome {
  const winnerId = params.winner_id;
  const loserId = params.loser_id;
  if (!Number.isInteger(winnerId) || (winnerId ?? 0) < 1) {
    return fail("memory_arbitrate", "winner_id must be a positive integer");
  }
  if (!Number.isInteger(loserId) || (loserId ?? 0) < 1) {
    return fail("memory_arbitrate", "loser_id must be a positive integer");
  }
  if (winnerId === loserId) {
    return fail("memory_arbitrate", "winner_id and loser_id must differ");
  }
  const winner = store.getNode(winnerId as number);
  if (!winner) {
    return fail("memory_arbitrate", `winner memory #${winnerId} not found`);
  }
  const loser = store.getNode(loserId as number);
  if (!loser) {
    return fail("memory_arbitrate", `loser memory #${loserId} not found`);
  }
  if (winner.status !== "active") {
    return fail(
      "memory_arbitrate",
      `winner memory #${winner.id} is ${winner.status}, not active`,
    );
  }
  if (loser.status !== "active") {
    return fail(
      "memory_arbitrate",
      `loser memory #${loser.id} is already ${loser.status}`,
    );
  }
  const reason = (params.reason ?? "").trim();
  const updated = store.arbitrate(
    winner.id,
    loser.id,
    reason,
    now.toISOString(),
  );
  return {
    ok: true,
    text: [
      `Arbitrated: #${winner.id} supersedes #${loser.id}.`,
      `winner: ${winner.claim}`,
      `loser: ${loser.claim} (status: ${updated?.status ?? "superseded"})`,
      reason ? `reason: ${reason}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    data: {
      tool: "memory_arbitrate",
      ok: true,
      winner_id: winner.id,
      loser_id: loser.id,
      loser_status: updated?.status ?? "superseded",
      reason,
    },
  };
}

export type TimelineParams = {
  id?: number;
  limit?: number;
};

export function timelineMemory(
  store: MemoryStore,
  params: TimelineParams,
): ToolOutcome {
  const id = params.id;
  if (!Number.isInteger(id) || (id ?? 0) < 1) {
    return fail("memory_timeline", "id must be a positive integer");
  }
  const node = store.getNode(id as number);
  if (!node) return fail("memory_timeline", `memory #${id} not found`);
  const limit = clampLimit(params.limit, 20, 100);
  const history = store.listHistory(node.id, limit);
  const corrections = store.listCorrections(node.id);
  const lines = [
    `## memory_timeline #${node.id}`,
    `claim: ${node.claim}`,
    `status: ${node.status} | correction_count: ${node.correctionCount}`,
  ];
  if (corrections.length > 0) {
    lines.push("", "corrections:");
    for (const correction of corrections) {
      lines.push(`- ${correction.at} ${correction.note}`);
    }
  }
  if (history.length > 0) {
    lines.push("", "revisions (newest first):");
    for (const entry of history) {
      const detail = entry.after ? `: ${truncateText(entry.after, 160)}` : "";
      lines.push(`- ${entry.at} ${entry.op}${detail}`);
    }
  }
  return {
    ok: true,
    text: lines.join("\n"),
    data: {
      tool: "memory_timeline",
      ok: true,
      id: node.id,
      claim: node.claim,
      status: node.status,
      correction_count: node.correctionCount,
      corrections: corrections.map((correction) => ({
        id: correction.id,
        at: correction.at,
        note: correction.note,
      })),
      history: history.map((entry) => ({
        id: entry.id,
        at: entry.at,
        op: entry.op,
        before: entry.before === null ? null : truncateText(entry.before, 500),
        after: entry.after === null ? null : truncateText(entry.after, 500),
      })),
    },
  };
}

export function editMemoryClaim(
  store: MemoryStore,
  id: number,
  rawClaim: string,
  now: Date,
): ToolOutcome {
  const existing = store.getNode(id);
  if (!existing) return fail("memory_edit", `memory #${id} not found`);
  const claimCheck = validateClaim(rawClaim);
  if (!claimCheck.ok) return fail("memory_edit", claimCheck.message);
  const duplicate = store.findNodeByClaim(claimCheck.value);
  if (duplicate && duplicate.id !== id) {
    return fail(
      "memory_edit",
      `duplicate claim: memory #${duplicate.id} already records this proposition`,
    );
  }
  const updated = store.updateNode(
    id,
    {
      claim: claimCheck.value,
      keywords: existing.keywords,
      body: existing.body,
      anchors: existing.anchors,
      status: existing.status,
      provisional: existing.provisional,
      now: now.toISOString(),
    },
    existing.baseHash,
  );
  return {
    ok: true,
    text: `Updated memory #${updated.id} (base_hash: ${updated.baseHash}).\nclaim: ${updated.claim}`,
    data: {
      tool: "memory_edit",
      ok: true,
      id: updated.id,
      base_hash: updated.baseHash,
      claim: updated.claim,
    },
  };
}

export function deleteMemory(store: MemoryStore, id: number): ToolOutcome {
  const node = store.getNode(id);
  if (!node) return fail("memory_delete", `memory #${id} not found`);
  store.deleteNode(id);
  return {
    ok: true,
    text: `Deleted memory #${id}: ${node.claim}`,
    data: { tool: "memory_delete", ok: true, id },
  };
}

export async function embedPendingVectors(
  store: MemoryStore,
  embedder: TextEmbedder,
  now: Date,
  limit = 16,
): Promise<number> {
  const pending = store.pendingEmbeddingNodes(embedder.modelId, limit);
  if (pending.length === 0) return 0;
  const vectors = await embedder.embed(
    pending.map((node) => embeddingTextForNode(node)),
  );
  const nowIso = now.toISOString();
  let stored = 0;
  for (let index = 0; index < pending.length; index += 1) {
    const node = pending[index];
    const vec = vectors[index];
    if (!node || !vec || vec.length === 0) continue;
    const normalized = normalizeVector(vec);
    store.setVector(
      node.id,
      embedder.modelId,
      normalized.length,
      normalized,
      node.baseHash,
      nowIso,
    );
    stored += 1;
  }
  return stored;
}

export type SemanticDuplicateHint = {
  id: number;
  claim: string;
  cosine: number;
  baseHash: string;
};

export async function semanticDuplicateHints(
  store: MemoryStore,
  embedder: TextEmbedder,
  node: MemoryNode,
): Promise<SemanticDuplicateHint[]> {
  const activeIds = new Set(
    store.listNodes("active").map((active) => active.id),
  );
  activeIds.delete(node.id);
  if (activeIds.size === 0) return [];
  const vectors = store
    .listVectors(embedder.modelId)
    .filter((entry) => activeIds.has(entry.nodeId));
  if (vectors.length === 0) return [];
  const [nodeVec] = await embedder.embed([embeddingTextForNode(node)]);
  if (!nodeVec || nodeVec.length === 0) return [];
  const neighbors = findSemanticNeighbors(nodeVec, vectors, {
    excludeId: node.id,
    minCosine: SEMANTIC_DUP_HINT_COS,
    limit: 2,
  });
  const hints: SemanticDuplicateHint[] = [];
  for (const neighbor of neighbors) {
    const other = store.getNode(neighbor.nodeId);
    if (!other) continue;
    hints.push({
      id: other.id,
      claim: other.claim,
      cosine: neighbor.cosine,
      baseHash: other.baseHash,
    });
  }
  return hints;
}

export async function semanticScoresForQuery(
  store: MemoryStore,
  embedder: TextEmbedder,
  query: string,
): Promise<Map<number, number> | undefined> {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  const vectors = store.listVectors(embedder.modelId);
  if (vectors.length === 0) return undefined;
  const [queryVec] = await embedder.embed([embeddingTextForQuery(trimmed)]);
  if (!queryVec || queryVec.length === 0) return undefined;
  const scores = semanticScores(queryVec, vectors);
  return scores.size > 0 ? scores : undefined;
}
