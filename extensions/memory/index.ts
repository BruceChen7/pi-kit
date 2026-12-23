import os from "node:os";
import path from "node:path";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createLogger } from "../shared/logger.ts";
import {
  type StructuredPayload,
  structuredResult,
} from "../shared/structured-result.ts";
import {
  DEFAULT_RECALL_LIMIT,
  type EmbeddingStatus,
  formatMemoryMessage,
  formatMemorySection,
  isAutoArbitrateEnabled,
  isMemoryDisabled,
  isProvisionalAutoArchiveEnabled,
  normalizeClaim,
  resolveCheckupHours,
  resolveEmbedTimeoutMs,
  resolveMemoryDir,
  resolveProvisionalAgedDays,
  resolveProvisionalArchiveDays,
} from "./core.ts";
import {
  E5_MODEL_ID,
  loadConfiguredEmbedder,
  type TextEmbedder,
} from "./embedder.ts";
import {
  type ArbitrateParams,
  arbitrateMemory,
  type DoctorParams,
  deleteMemory,
  doctorMemory,
  editMemoryClaim,
  embedPendingVectors,
  evaluateToolCall,
  hotMemories,
  type QueryParams,
  queryMemory,
  type RecallHit,
  readSection,
  recallForPrompt,
  recordCompactionHandoff,
  runCheckup,
  semanticDuplicateHints,
  semanticScoresForQuery,
  type TimelineParams,
  type ToolOutcome,
  timelineMemory,
  touchMemory,
  type UpsertParams,
  upsertMemory,
} from "./operations.ts";
import { resolveProjectKey } from "./project.ts";
import { MemoryStore } from "./store.ts";

const log = createLogger("memory", { stderr: null });

const nodeStatusSchema = Type.Union([
  Type.Literal("active"),
  Type.Literal("superseded"),
  Type.Literal("archived"),
]);

const querySchema = Type.Object({
  query: Type.String(),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  status: Type.Optional(Type.Union([nodeStatusSchema, Type.Literal("all")])),
});

const sectionSchema = Type.Object({
  id: Type.Integer({ minimum: 1 }),
});

const touchSchema = Type.Object({
  id: Type.Integer({ minimum: 1 }),
});

const hotSchema = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
});

const doctorSchema = Type.Object({
  stale_days: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
});

const arbitrateSchema = Type.Object({
  winner_id: Type.Integer({ minimum: 1 }),
  loser_id: Type.Integer({ minimum: 1 }),
  reason: Type.Optional(Type.String()),
});

const timelineSchema = Type.Object({
  id: Type.Integer({ minimum: 1 }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
});

const upsertSchema = Type.Object({
  id: Type.Optional(Type.Integer({ minimum: 1 })),
  base_hash: Type.Optional(Type.String()),
  claim: Type.Optional(Type.String()),
  keywords: Type.Optional(
    Type.Union([Type.String(), Type.Array(Type.String())]),
  ),
  body: Type.Optional(Type.String()),
  anchors: Type.Optional(Type.String()),
  links: Type.Optional(
    Type.Union([
      Type.Array(
        Type.Object({
          id: Type.Integer({ minimum: 1 }),
          rel: Type.Optional(Type.String()),
        }),
      ),
      Type.Literal("none"),
    ]),
  ),
  provisional: Type.Optional(Type.Integer({ minimum: 0, maximum: 2 })),
  status: Type.Optional(nodeStatusSchema),
  pinned: Type.Optional(Type.Boolean()),
  pin_reason: Type.Optional(Type.String()),
  redline: Type.Optional(
    Type.Union([
      Type.Object({
        trigger: Type.String(),
        correct_action: Type.Optional(Type.String()),
        level: Type.Optional(
          Type.Union([Type.Literal("block"), Type.Literal("warn")]),
        ),
      }),
      Type.Null(),
    ]),
  ),
  hook: Type.Optional(Type.String()),
  corrected: Type.Optional(Type.String()),
});

function sessionIdOf(ctx: ExtensionContext): string {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return "ephemeral";
  }
}

function projectKeyOf(ctx: ExtensionContext): string {
  return resolveProjectKey(ctx.cwd);
}

export type MemoryExtensionDeps = {
  loadEmbedder?: () => Promise<TextEmbedder | null>;
};

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => finish(undefined), ms);
    promise.then(
      (value) => finish(value),
      () => finish(undefined),
    );
  });
}

export function createMemoryExtension(
  pi: ExtensionAPI,
  deps: MemoryExtensionDeps = {},
): void {
  if (isMemoryDisabled(process.env)) {
    log.info("memory disabled via PI_MEMORY_DISABLED");
    return;
  }

  const dbPath = path.join(
    resolveMemoryDir(process.env, os.homedir()),
    "memory.db",
  );
  let store: MemoryStore | null = null;

  const getStore = (): MemoryStore => {
    if (!store) store = MemoryStore.open(dbPath);
    return store;
  };

  const loadEmbedder = deps.loadEmbedder ?? loadConfiguredEmbedder;
  const embedTimeoutMs = resolveEmbedTimeoutMs(process.env);
  let embedder: TextEmbedder | null = null;
  let embedderLoad: Promise<TextEmbedder | null> | null = null;
  let embedderResolved = false;
  let embedRunning = false;
  let embedQueued = false;

  const ensureEmbedder = (): Promise<TextEmbedder | null> => {
    if (embedder) return Promise.resolve(embedder);
    if (embedderLoad) return embedderLoad;
    embedderLoad = loadEmbedder()
      .then((loaded) => {
        embedder = loaded;
        embedderResolved = true;
        if (!loaded) log.info("memory embedder unavailable; lexical fallback");
        return loaded;
      })
      .catch((error) => {
        log.warn("memory embedder load failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        embedderResolved = true;
        return null;
      });
    return embedderLoad;
  };

  const readyEmbedder = async (): Promise<TextEmbedder | null> => {
    if (embedder) return embedder;
    if (!embedderLoad) return null;
    return (await withTimeout(embedderLoad, embedTimeoutMs)) ?? null;
  };

  const semanticScoresFor = async (
    memory: MemoryStore,
    query: string,
  ): Promise<ReadonlyMap<number, number> | undefined> => {
    try {
      const active = await readyEmbedder();
      if (!active) return undefined;
      return await withTimeout(
        semanticScoresForQuery(memory, active, query),
        embedTimeoutMs,
      );
    } catch (error) {
      log.warn("memory semantic recall failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  };

  const embeddingStatusFor = async (
    memory: MemoryStore,
  ): Promise<EmbeddingStatus> => {
    const ready = await readyEmbedder();
    const model = ready?.modelId ?? embedder?.modelId ?? E5_MODEL_ID;
    const coverage = memory.embeddingCoverage(model);
    return {
      model,
      ready: Boolean(ready),
      active: coverage.active,
      embedded: coverage.embedded,
      pending: coverage.pending,
    };
  };

  const logRecall = (
    memory: MemoryStore,
    source: string,
    query: string,
    hits: Array<{ id: number; score?: number; confidence?: number }>,
  ): void => {
    try {
      memory.recordRecall({
        at: new Date().toISOString(),
        source,
        query: query.slice(0, 200),
        hits,
      });
    } catch (error) {
      log.warn("memory recall log failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const recallHitsFromOutcome = (
    outcome: ToolOutcome,
  ): Array<{ id: number; score?: number; confidence?: number }> => {
    const data = outcome.data as Record<string, unknown>;
    if (!Array.isArray(data.hits)) return [];
    const hits: Array<{
      id: number;
      score?: number;
      confidence?: number;
    }> = [];
    for (const hit of data.hits) {
      if (!hit || typeof hit !== "object") continue;
      const item = hit as {
        id?: unknown;
        score?: unknown;
        confidence?: unknown;
      };
      if (typeof item.id !== "number") continue;
      const entry: { id: number; score?: number; confidence?: number } = {
        id: item.id,
      };
      if (typeof item.score === "number") entry.score = item.score;
      if (typeof item.confidence === "number") {
        entry.confidence = item.confidence;
      }
      hits.push(entry);
    }
    return hits;
  };

  const kickEmbedding = (): void => {
    if (embedRunning) {
      embedQueued = true;
      return;
    }
    embedRunning = true;
    void (async () => {
      try {
        const active = await ensureEmbedder();
        if (!active) return;
        const memory = getStore();
        do {
          embedQueued = false;
          for (let batch = 0; batch < 20; batch += 1) {
            const count = await embedPendingVectors(
              memory,
              active,
              new Date(),
              16,
            );
            if (count === 0) break;
          }
        } while (embedQueued);
      } catch (error) {
        log.warn("memory embedding backfill failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        embedRunning = false;
      }
    })();
  };

  const checkupHours = resolveCheckupHours(process.env);
  const autoArbitrate = isAutoArbitrateEnabled(process.env);
  const provisionalAgedDays = resolveProvisionalAgedDays(process.env);
  const provisionalArchiveDays = resolveProvisionalArchiveDays(process.env);
  const autoArchiveProvisional = isProvisionalAutoArchiveEnabled(process.env);
  const checkupMetaKey = "last_checkup_at";

  let sessionId = "ephemeral";
  let projectKey: string | null = null;
  let wakeupDone = false;
  let startupHandoff: string | null = null;
  let pendingHandoff: string | null = null;
  const injectedRecallTurn = new Map<number, number>();
  let userTurnCount = 0;
  const retrievedIds = new Set<number>();
  const pendingFailures = new Map<string, { claim: string; error: string }>();
  const dirtyProvisionalIds = new Set<number>();
  let supplementReminded = false;

  const trackUpsertResult = (
    memory: MemoryStore,
    outcome: ToolOutcome,
    params: UpsertParams,
  ): void => {
    const key =
      params.id !== undefined
        ? `id:${params.id}`
        : `claim:${normalizeClaim(params.claim ?? "")}`;
    if (!outcome.ok) {
      const error = String(
        (outcome.data as { error?: unknown }).error ?? outcome.text,
      );
      pendingFailures.set(key, {
        claim: params.claim ?? `#${params.id ?? "?"}`,
        error,
      });
      return;
    }
    pendingFailures.delete(key);
    const data = outcome.data as Record<string, unknown>;
    const id = typeof data.id === "number" ? data.id : params.id;
    if (
      typeof id !== "number" ||
      (data.action !== "created" && data.action !== "updated")
    )
      return;
    const node = memory.getNode(id);
    if (node && node.provisional === 2) dirtyProvisionalIds.add(id);
    else dirtyProvisionalIds.delete(id);
  };

  const trackRetrieved = (outcome: ToolOutcome): void => {
    const data = outcome.data as Record<string, unknown>;
    if (data.tool === "memory_section" && typeof data.id === "number") {
      retrievedIds.add(data.id);
    }
    const hits = data.hits;
    if (Array.isArray(hits)) {
      for (const hit of hits) {
        if (hit && typeof hit === "object") {
          const id = (hit as { id?: unknown }).id;
          if (typeof id === "number") retrievedIds.add(id);
        }
      }
    }
    const nodes = data.nodes;
    if (Array.isArray(nodes)) {
      for (const node of nodes) {
        if (node && typeof node === "object") {
          const id = (node as { id?: unknown }).id;
          if (typeof id === "number") retrievedIds.add(id);
        }
      }
    }
  };

  const runTool = async (
    fn: (memory: MemoryStore) => ToolOutcome | Promise<ToolOutcome>,
  ): Promise<AgentToolResult<StructuredPayload>> => {
    try {
      const outcome = await fn(getStore());
      trackRetrieved(outcome);
      return structuredResult(outcome.text, outcome.data);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn("memory tool failed", { error: message });
      return structuredResult(`⚠️ memory error: ${message}`, {
        tool: "memory",
        ok: false,
        error: message,
      });
    }
  };

  pi.registerTool({
    name: "memory_query",
    label: "Memory Query",
    description:
      "Search cross-session memory for claims relevant to a query. Returns matching claims, keywords, anchors and use counts (not body or base_hash).",
    promptSnippet:
      "memory_query: search cross-session memory for relevant claims.",
    promptGuidelines: [
      "Use memory_query before acting on an established rule or past decision.",
      "Call memory_section on a hit when you need its body, edges, history or base_hash before editing.",
    ],
    parameters: querySchema,
    execute(_id, params, _signal, _onUpdate, _ctx) {
      return runTool(async (memory) => {
        const queryParams = params as QueryParams;
        const semantic = await semanticScoresFor(
          memory,
          queryParams.query ?? "",
        );
        const outcome = queryMemory(memory, queryParams, { semantic });
        if (outcome.ok) {
          logRecall(
            memory,
            "memory_query",
            queryParams.query ?? "",
            recallHitsFromOutcome(outcome),
          );
        }
        return outcome;
      });
    },
  });

  pi.registerTool({
    name: "memory_upsert",
    label: "Memory Upsert",
    description:
      "Create or update one falsifiable memory claim with required keywords. Updates require id + base_hash from memory_section.",
    promptSnippet:
      "memory_upsert: save or update a falsifiable claim in cross-session memory.",
    promptGuidelines: [
      "Use memory_upsert to store a durable conclusion (rule, decision, root cause) as one declarative claim with keywords.",
      "Before updating, call memory_section to read the node and its base_hash, then pass id and base_hash to memory_upsert.",
      'On create, pass links with ids returned by this turn\'s memory_query/memory_section, or links="none".',
      "When the user corrects an existing rule, update it with corrected describing the correction; repeated corrections escalate to a pre-action notice and then a hard block.",
      'Attach an action trigger with hook="tool[,tool]:regex" (or hook="none" when no tool call applies); the second correction asks for a hook, the third blocks matching actions.',
      "Duplicate claims are rejected with the existing node id; update that node instead.",
    ],
    parameters: upsertSchema,
    execute(_id, params, _signal, _onUpdate, _ctx) {
      return runTool(async (memory) => {
        const upsertParams = params as UpsertParams;
        const outcome = upsertMemory(memory, upsertParams, new Date(), {
          retrievedIds,
        });
        let finalOutcome = outcome;
        if (outcome.ok) {
          const data = outcome.data as Record<string, unknown>;
          const shouldHint =
            data.action === "created" ||
            upsertParams.claim !== undefined ||
            upsertParams.keywords !== undefined;
          if (shouldHint) {
            try {
              const active = await readyEmbedder();
              const id = typeof data.id === "number" ? data.id : undefined;
              if (active && id !== undefined) {
                const node = memory.getNode(id);
                if (node) {
                  const hints = await withTimeout(
                    semanticDuplicateHints(memory, active, node),
                    embedTimeoutMs,
                  );
                  if (hints && hints.length > 0) {
                    const existingNotes = Array.isArray(data.notes)
                      ? data.notes.map(String)
                      : [];
                    const hintNotes = hints.map(
                      (hint) =>
                        `补提：语义相近记忆 #${hint.id} (cos ${hint.cosine})「${hint.claim}」——像同一件事吗？若重复，用 memory_arbitrate 或 memory_upsert(id=${hint.id}, base_hash=${hint.baseHash}, status="superseded")。`,
                    );
                    finalOutcome = {
                      ...outcome,
                      text: [outcome.text, ...hintNotes].join("\n"),
                      data: {
                        ...data,
                        notes: [...existingNotes, ...hintNotes],
                        semantic_similar: hints.map((hint) => ({
                          id: hint.id,
                          cosine: hint.cosine,
                          claim: hint.claim,
                        })),
                      } as StructuredPayload,
                    };
                  }
                }
              }
            } catch (error) {
              log.warn("memory semantic duplicate hint failed", {
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
        trackUpsertResult(memory, finalOutcome, upsertParams);
        if (finalOutcome.ok) kickEmbedding();
        return finalOutcome;
      });
    },
  });

  pi.registerTool({
    name: "memory_section",
    label: "Memory Section",
    description:
      "Read one memory node in full: claim, body, base_hash, keywords, anchors, pinned/redline state, edges and recent history.",
    promptSnippet:
      "memory_section: read a memory node's full content and base_hash.",
    promptGuidelines: [
      "Use memory_section to read a node's full body and base_hash before editing it.",
    ],
    parameters: sectionSchema,
    execute(_id, params, _signal, _onUpdate, _ctx) {
      return runTool((memory) =>
        readSection(memory, (params as { id: number }).id),
      );
    },
  });

  pi.registerTool({
    name: "memory_touch",
    label: "Memory Touch",
    description:
      "Record that a memory node was actually relied on, bumping its use count and last-used timestamp.",
    promptSnippet: "memory_touch: record that a memory shaped a decision.",
    promptGuidelines: [
      "Use memory_touch when a retrieved memory actually shaped a decision or answer; skimming does not count.",
    ],
    parameters: touchSchema,
    execute(_id, params, _signal, _onUpdate, _ctx) {
      return runTool((memory) => {
        const id = (params as { id: number }).id;
        const now = new Date();
        const outcome = touchMemory(memory, id, now);
        if (outcome.ok) {
          try {
            memory.markRecallTouched(id, now.toISOString());
          } catch (error) {
            log.warn("memory mark recall touched failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return outcome;
      });
    },
  });

  pi.registerTool({
    name: "memory_hot",
    label: "Memory Hot",
    description:
      "List pinned memories first, then the most recently used and frequently touched memory nodes.",
    promptSnippet: "memory_hot: list pinned and recently used memories.",
    promptGuidelines: [
      "Call memory_hot first at wake or at the start of a task to see pinned rules and recent memories; pinned claims live here, not in the system prompt.",
      "Use memory_hot when memory_query cannot find the words, to see what has been active lately.",
    ],
    parameters: hotSchema,
    execute(_id, params, _signal, _onUpdate, _ctx) {
      return runTool((memory) =>
        hotMemories(memory, (params as { limit?: number }).limit),
      );
    },
  });

  pi.registerTool({
    name: "memory_doctor",
    label: "Memory Doctor",
    description:
      "Scan the memory store for health problems: orphan nodes, stale unused nodes, unverified provisional claims and near-duplicate conflict candidates.",
    promptSnippet:
      "memory_doctor: scan memory for orphans, stale nodes and conflicts.",
    promptGuidelines: [
      "Use memory_doctor to check memory health before maintenance or when results look contradictory.",
      "Use memory_arbitrate after memory_doctor reports a conflict to supersede the losing claim.",
    ],
    parameters: doctorSchema,
    execute(_id, params, _signal, _onUpdate, _ctx) {
      return runTool(async (memory) => {
        const embedding = await embeddingStatusFor(memory);
        return doctorMemory(memory, new Date(), params as DoctorParams, {
          embedding,
          provisionalAgedDays,
          provisionalArchiveDays,
        });
      });
    },
  });

  pi.registerTool({
    name: "memory_arbitrate",
    label: "Memory Arbitrate",
    description:
      "Resolve a conflict or outdated claim: mark the loser superseded and link the winner as superseding it.",
    promptSnippet:
      "memory_arbitrate: supersede a losing claim with the winning one.",
    promptGuidelines: [
      "Use memory_arbitrate with winner_id and loser_id when two claims conflict or one is outdated.",
    ],
    parameters: arbitrateSchema,
    execute(_id, params, _signal, _onUpdate, _ctx) {
      return runTool((memory) =>
        arbitrateMemory(memory, params as ArbitrateParams, new Date()),
      );
    },
  });

  pi.registerTool({
    name: "memory_timeline",
    label: "Memory Timeline",
    description: "Show a memory node's revision history and correction ledger.",
    promptSnippet:
      "memory_timeline: show a memory node's revisions and corrections.",
    promptGuidelines: [
      "Use memory_timeline to inspect a node's history and how many times it was corrected.",
    ],
    parameters: timelineSchema,
    execute(_id, params, _signal, _onUpdate, _ctx) {
      return runTool((memory) =>
        timelineMemory(memory, params as TimelineParams),
      );
    },
  });

  pi.registerCommand("memory", {
    description:
      "Human memory maintenance: /memory [list | show <id> | edit <id> <claim> | delete <id> | doctor | help]",
    handler: async (args, ctx) => {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const [subcommand = "list", ...rest] = tokens;
      try {
        const memory = getStore();
        const reply = (text: string, level: "info" | "warning" = "info") => {
          ctx.ui.notify(text, level);
        };
        if (subcommand === "list") {
          const nodes = memory.listNodes("all");
          if (nodes.length === 0) {
            reply("No memories stored yet.");
            return;
          }
          reply(
            nodes
              .map(
                (node) =>
                  `#${node.id} [${node.status}${node.pinned ? ", pinned" : ""}] ${node.claim}`,
              )
              .join("\n"),
          );
          return;
        }
        if (subcommand === "show") {
          const id = Number(rest[0]);
          if (!Number.isInteger(id) || id < 1) {
            reply("Usage: /memory show <id>", "warning");
            return;
          }
          const outcome = readSection(memory, id);
          reply(outcome.text, outcome.ok ? "info" : "warning");
          return;
        }
        if (subcommand === "edit") {
          const id = Number(rest[0]);
          const claim = rest.slice(1).join(" ");
          if (!Number.isInteger(id) || id < 1 || !claim) {
            reply("Usage: /memory edit <id> <claim>", "warning");
            return;
          }
          const outcome = editMemoryClaim(memory, id, claim, new Date());
          reply(outcome.text, outcome.ok ? "info" : "warning");
          return;
        }
        if (subcommand === "delete") {
          const id = Number(rest[0]);
          if (!Number.isInteger(id) || id < 1) {
            reply("Usage: /memory delete <id>", "warning");
            return;
          }
          const outcome = deleteMemory(memory, id);
          reply(outcome.text, outcome.ok ? "info" : "warning");
          return;
        }
        if (subcommand === "embed") {
          kickEmbedding();
          reply("Embedding pending memories in background.");
          return;
        }
        if (subcommand === "doctor") {
          const id = Number(rest[0]);
          const embedding = await embeddingStatusFor(memory);
          const outcome = doctorMemory(
            memory,
            new Date(),
            Number.isInteger(id) && id > 0 ? { stale_days: id } : {},
            {
              embedding,
              provisionalAgedDays,
              provisionalArchiveDays,
            },
          );
          reply(outcome.text);
          return;
        }
        reply(
          "Usage: /memory [list | show <id> | edit <id> <claim> | delete <id> | doctor [days] | embed | help]",
          "warning",
        );
      } catch (error) {
        ctx.ui.notify(
          `memory command failed: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      const memory = getStore();
      sessionId = sessionIdOf(ctx);
      projectKey = projectKeyOf(ctx);
      wakeupDone = false;
      pendingHandoff = null;
      injectedRecallTurn.clear();
      userTurnCount = 0;
      pendingFailures.clear();
      dirtyProvisionalIds.clear();
      supplementReminded = false;
      startupHandoff = memory.latestHandoff(projectKey)?.summary ?? null;
      kickEmbedding();
    } catch (error) {
      log.warn("memory session_start failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    try {
      const memory = getStore();
      if (sessionId === "ephemeral") sessionId = sessionIdOf(ctx);
      event.systemPromptOptions.sections.memory = formatMemorySection();

      let handoff: string | undefined;
      if (pendingHandoff) {
        handoff = pendingHandoff;
        pendingHandoff = null;
        wakeupDone = true;
      } else if (!wakeupDone) {
        handoff = startupHandoff ?? undefined;
        wakeupDone = true;
      }

      let hits: RecallHit[] = [];
      if (event.messageType === "user") {
        supplementReminded = false;
        retrievedIds.clear();
        userTurnCount += 1;
        if (event.prompt.trim()) {
          const exclude = new Set<number>();
          for (const [id, turn] of injectedRecallTurn) {
            if (turn >= userTurnCount - 1) exclude.add(id);
          }
          const semantic = await semanticScoresFor(memory, event.prompt);
          hits = recallForPrompt(memory, event.prompt, {
            limit: DEFAULT_RECALL_LIMIT,
            excludeIds: exclude,
            semantic,
          });
          logRecall(
            memory,
            "auto_recall",
            event.prompt,
            hits.map((hit) => ({
              id: hit.id,
              score: hit.score,
              confidence: hit.confidence,
            })),
          );
          for (const hit of hits) {
            injectedRecallTurn.set(hit.id, userTurnCount);
            retrievedIds.add(hit.id);
          }
        }
      }

      let checkup: string | undefined;
      if (checkupHours > 0) {
        const lastRaw = memory.getMeta(checkupMetaKey);
        const lastMs = lastRaw ? Date.parse(lastRaw) : Number.NaN;
        const now = new Date();
        const due =
          !Number.isFinite(lastMs) ||
          now.getTime() - lastMs >= checkupHours * 3_600_000;
        if (due) {
          const loading =
            !embedder && !embedderResolved && embedderLoad !== null;
          if (loading) {
            kickEmbedding();
          } else {
            const embedding = await embeddingStatusFor(memory);
            if (embedding.ready && embedding.pending > 0) {
              kickEmbedding();
            } else {
              const result = runCheckup(memory, now, {
                autoArbitrate,
                embedding,
                autoArchiveProvisional,
                provisionalAgedDays,
                provisionalArchiveDays,
              });
              memory.setMeta(checkupMetaKey, now.toISOString());
              if (result.hasIssues) checkup = result.text;
            }
          }
        }
      }

      const content = formatMemoryMessage({
        handoff,
        hits: hits.map((hit) => ({
          id: hit.id,
          claim: hit.claim,
          anchors: hit.anchors,
        })),
        checkup,
      });
      if (!content) return undefined;
      return {
        message: {
          customType: "memory-context",
          content,
          display: false,
        },
      };
    } catch (error) {
      log.warn("memory before_agent_start failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  });

  pi.on("tool_call", async (event) => {
    try {
      const decision = evaluateToolCall(
        getStore(),
        event.toolName,
        event.input,
        new Date(),
      );
      if (decision?.action === "block") {
        return { block: true, reason: decision.reason };
      }
      if (decision?.action === "notify") {
        try {
          await pi.sendMessage(
            {
              customType: "memory-correction",
              content: decision.reason,
              display: false,
            },
            { deliverAs: "steer" },
          );
        } catch (error) {
          log.warn("memory correction notify failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      log.warn("memory tool_call failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return undefined;
  });

  pi.on("agent_before_settle", async () => {
    if (supplementReminded) return undefined;
    const lines: string[] = [];
    try {
      if (pendingFailures.size > 0) {
        lines.push(
          "补提：以下记忆写入未成功，请重试 memory_upsert 或向用户说明:",
        );
        for (const item of pendingFailures.values()) {
          lines.push(`- ${item.claim} — ${item.error}`);
        }
      }
      if (dirtyProvisionalIds.size > 0) {
        const memory = getStore();
        const items: string[] = [];
        for (const id of dirtyProvisionalIds) {
          const node = memory.getNode(id);
          if (node) items.push(`- #${node.id} ${node.claim}`);
        }
        if (items.length > 0) {
          lines.push(
            "未决态：以下 provisional=2 记忆已写入但尚未定稿，确认后用 memory_section + memory_upsert(base_hash, provisional=0):",
            ...items,
          );
        }
      }
    } catch (error) {
      log.warn("memory agent_before_settle failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    if (lines.length === 0) return undefined;
    supplementReminded = true;
    pendingFailures.clear();
    dirtyProvisionalIds.clear();
    return {
      entries: [
        {
          type: "custom_message" as const,
          customType: "memory-supplement",
          content: `<memory-supplement>\n${lines.join("\n")}\n</memory-supplement>`,
          display: false,
        },
      ],
      continue: true,
    };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    try {
      const memory = getStore();
      const messages = [
        ...event.preparation.messagesToSummarize,
        ...event.preparation.turnPrefixMessages,
      ];
      const key = projectKey ?? projectKeyOf(ctx);
      const summary = recordCompactionHandoff(
        memory,
        sessionIdOf(ctx),
        key,
        messages,
        new Date(),
      );
      if (summary) pendingHandoff = summary;
    } catch (error) {
      log.warn("memory session_before_compact failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return undefined;
  });

  pi.on("session_compact_failed", async () => {
    pendingHandoff = null;
  });

  pi.on("session_shutdown", async () => {
    try {
      store?.close();
    } catch (error) {
      log.warn("memory close failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    store = null;
    embedder = null;
    embedderLoad = null;
    embedderResolved = false;
    pendingFailures.clear();
    dirtyProvisionalIds.clear();
    supplementReminded = false;
  });
}

export default function memoryExtension(pi: ExtensionAPI): void {
  createMemoryExtension(pi);
}
