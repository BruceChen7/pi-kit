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
  formatMemoryMessage,
  formatMemorySection,
  isAutoArbitrateEnabled,
  isMemoryDisabled,
  isProvisionalAutoArchiveEnabled,
  recallQueryOf,
  resolveCheckupHours,
  resolveProvisionalAgedDays,
  resolveProvisionalArchiveDays,
} from "./format.ts";
import { resolveProjectKey } from "./project.ts";
import { createSidecarRpc, type MemoryRpc } from "./rpc.ts";
import {
  beginUserTurn,
  clearPendingHandoff,
  ensureSessionIdentity,
  failEmbedding,
  finishEmbeddingCycle,
  handoffStartupLoaded,
  initialMemorySessionState,
  recordCompactionHandoff,
  recordRecallHits,
  recordRetrievedOutcome,
  recordUpsertResult,
  requestEmbedding,
  retrievedIdsOf,
  shutdownSession,
  startSession,
  takePendingHandoff,
  takeSettleReminder,
} from "./session-state.ts";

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

const sectionSchema = Type.Object({ id: Type.Integer({ minimum: 1 }) });
const touchSchema = Type.Object({ id: Type.Integer({ minimum: 1 }) });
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

type ToolOutcome = {
  ok: boolean;
  text: string;
  data: Record<string, StructuredPayload>;
};
type RecallHit = {
  id: number;
  claim: string;
  anchors: string;
  score?: number;
  confidence?: number;
};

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
  rpc?: MemoryRpc;
};

export function createMemoryExtension(
  pi: ExtensionAPI,
  deps: MemoryExtensionDeps = {},
): void {
  if (isMemoryDisabled(process.env)) {
    log.info("memory disabled via PI_MEMORY_DISABLED");
    return;
  }

  const rpc = deps.rpc ?? createSidecarRpc();
  const checkupHours = resolveCheckupHours(process.env);
  const provisionalConfig = {
    provisional_aged_days: resolveProvisionalAgedDays(process.env),
    provisional_archive_days: resolveProvisionalArchiveDays(process.env),
  };
  const checkupConfig = {
    checkup_hours: checkupHours,
    auto_arbitrate: isAutoArbitrateEnabled(process.env),
    auto_archive_provisional: isProvisionalAutoArchiveEnabled(process.env),
    ...provisionalConfig,
  };

  let sessionState = initialMemorySessionState();

  const kickEmbedding = (): void => {
    const requested = requestEmbedding(sessionState);
    sessionState = requested.state;
    if (!requested.start) return;
    void (async () => {
      for (;;) {
        try {
          for (;;) {
            for (let batch = 0; batch < 20; batch += 1) {
              const result = await rpc.call<{ count?: number }>(
                "ext.embedPending",
                { limit: 16 },
              );
              if (!result || (result.count ?? 0) === 0) break;
            }
            const cycle = finishEmbeddingCycle(sessionState);
            sessionState = cycle.state;
            if (!cycle.again) return;
          }
        } catch (error) {
          log.warn("memory embedding backfill failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          const failed = failEmbedding(sessionState);
          sessionState = failed.state;
          if (!failed.retry) return;
        }
      }
    })();
  };

  const trackRetrieved = (outcome: ToolOutcome): void => {
    sessionState = recordRetrievedOutcome(sessionState, outcome.data);
  };

  const trackUpsertOutcome = (
    outcome: {
      ok: boolean;
      text?: string;
      data?: Record<string, unknown>;
    },
    params: { id?: number; claim?: string },
  ): void => {
    sessionState = recordUpsertResult(sessionState, params, outcome);
  };

  const runTool = async (
    tool: string,
    fn: () => Promise<ToolOutcome> | ToolOutcome,
  ): Promise<AgentToolResult<StructuredPayload>> => {
    try {
      const outcome = await fn();
      trackRetrieved(outcome);
      return structuredResult(outcome.text, outcome.data);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn("memory tool failed", { tool, error: message });
      return structuredResult(`⚠️ memory error: ${message}`, {
        tool,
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
    execute(_id, params) {
      return runTool("memory_query", () =>
        rpc.call<ToolOutcome>("ext.query", {
          query: params.query,
          limit: params.limit,
          status: params.status,
          semantic: true,
        }),
      );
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
    execute(_id, params) {
      return runTool("memory_upsert", async () => {
        try {
          const outcome = await rpc.call<ToolOutcome>("ext.upsert", {
            ...params,
            retrieved_ids: retrievedIdsOf(sessionState),
          });
          trackUpsertOutcome(outcome, params);
          if (outcome.ok) kickEmbedding();
          return outcome;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          trackUpsertOutcome(
            { ok: false, text: message, data: { error: message } },
            params,
          );
          throw error;
        }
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
    execute(_id, params) {
      return runTool("memory_section", () =>
        rpc.call<ToolOutcome>("ext.section", { id: params.id }),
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
    execute(_id, params) {
      return runTool("memory_touch", () =>
        rpc.call<ToolOutcome>("ext.touch", { id: params.id }),
      );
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
    execute(_id, params) {
      return runTool("memory_hot", () =>
        rpc.call<ToolOutcome>("ext.hot", { limit: params.limit }),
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
    execute(_id, params) {
      return runTool("memory_doctor", () =>
        rpc.call<ToolOutcome>("ext.doctor", {
          stale_days: params.stale_days,
          ...provisionalConfig,
        }),
      );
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
    execute(_id, params) {
      return runTool("memory_arbitrate", () =>
        rpc.call<ToolOutcome>("ext.arbitrate", { ...params }),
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
    execute(_id, params) {
      return runTool("memory_timeline", () =>
        rpc.call<ToolOutcome>("ext.timeline", {
          id: params.id,
          limit: params.limit,
        }),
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
        const reply = (text: string, level: "info" | "warning" = "info") =>
          ctx.ui.notify(text, level);
        if (subcommand === "list") {
          const result = await rpc.call<{
            nodes?: Array<{
              id: number;
              status: string;
              pinned: boolean;
              claim: string;
            }>;
          }>("ext.listNodes", {});
          const nodes = result?.nodes ?? [];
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
          const outcome = await rpc.call<ToolOutcome>("ext.section", { id });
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
          const outcome = await rpc.call<ToolOutcome>("ext.editClaim", {
            id,
            claim,
          });
          reply(outcome.text, outcome.ok ? "info" : "warning");
          return;
        }
        if (subcommand === "delete") {
          const id = Number(rest[0]);
          if (!Number.isInteger(id) || id < 1) {
            reply("Usage: /memory delete <id>", "warning");
            return;
          }
          const outcome = await rpc.call<ToolOutcome>("ext.delete", { id });
          reply(outcome.text, outcome.ok ? "info" : "warning");
          return;
        }
        if (subcommand === "embed") {
          kickEmbedding();
          reply("Embedding pending memories in background.");
          return;
        }
        if (subcommand === "doctor") {
          const days = Number(rest[0]);
          const outcome = await rpc.call<ToolOutcome>("ext.doctor", {
            ...(Number.isInteger(days) && days > 0 ? { stale_days: days } : {}),
            ...provisionalConfig,
          });
          reply(outcome.text, outcome.ok ? "info" : "warning");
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
    const sessionId = sessionIdOf(ctx);
    let projectKey: string | null = null;
    try {
      projectKey = projectKeyOf(ctx);
    } catch {
      projectKey = null;
    }
    sessionState = startSession(sessionState, { sessionId, projectKey });
    const sessionEpoch = sessionState.sessionEpoch;
    try {
      const result = await rpc.call<{ handoff?: { summary?: string } | null }>(
        "ext.latestHandoff",
        {
          project_key: sessionState.projectKey,
        },
      );
      sessionState = handoffStartupLoaded(
        sessionState,
        result?.handoff?.summary ?? null,
        sessionEpoch,
      );
      kickEmbedding();
    } catch (error) {
      log.warn("memory session_start failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    try {
      sessionState = ensureSessionIdentity(sessionState, sessionIdOf(ctx));
      event.systemPromptOptions.sections.memory = formatMemorySection();
      const taken = takePendingHandoff(sessionState);
      sessionState = taken.state;
      const handoff = taken.handoff;
      let hits: RecallHit[] = [];
      if (event.messageType === "user") {
        const turn = beginUserTurn(sessionState);
        sessionState = turn.state;
        const query = recallQueryOf(event.prompt);
        if (query) {
          try {
            const result = await rpc.call<{ hits?: RecallHit[] }>(
              "ext.recallForPrompt",
              {
                prompt: query,
                limit: DEFAULT_RECALL_LIMIT,
                exclude_ids: turn.excludeIds,
                semantic: true,
                log: true,
              },
            );
            hits = Array.isArray(result?.hits) ? result.hits : [];
          } catch (error) {
            log.warn("memory semantic recall failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
          sessionState = recordRecallHits(sessionState, hits);
        }
      }
      let checkup: string | undefined;
      if (checkupHours > 0) {
        try {
          const result = await rpc.call<{
            ran?: boolean;
            pending_embeddings?: boolean;
            has_issues?: boolean;
            text?: string;
          }>("ext.maybeCheckup", { ...checkupConfig });
          if (result?.pending_embeddings) kickEmbedding();
          else if (result?.ran && result.has_issues) checkup = result.text;
        } catch (error) {
          log.warn("memory checkup failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const content = formatMemoryMessage({
        handoff,
        hits: hits.map((hit) => ({
          id: hit.id,
          claim: hit.claim,
          anchors: hit.anchors ?? "",
        })),
        checkup,
      });
      if (!content) return undefined;
      return {
        message: { customType: "memory-context", content, display: false },
      };
    } catch (error) {
      log.warn("memory before_agent_start failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  });

  pi.on("tool_call", async (event) => {
    if (event.toolName.startsWith("memory_")) return undefined;
    try {
      const result = await rpc.call<{
        decision?: {
          action: "block" | "notify";
          reason: string;
          redlineId: number;
        } | null;
      }>("ext.evaluateToolCall", {
        tool_name: event.toolName,
        input: event.input,
      });
      const decision = result?.decision ?? null;
      if (decision?.action === "block")
        return { block: true, reason: decision.reason };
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
    const reminder = takeSettleReminder(sessionState);
    sessionState = reminder.state;
    if (reminder.lines.length === 0) return undefined;
    return {
      entries: [
        {
          type: "custom_message" as const,
          customType: "memory-supplement",
          content: `<memory-supplement>\n${reminder.lines.join("\n")}\n</memory-supplement>`,
          display: false,
        },
      ],
      continue: true,
    };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    try {
      const messages = [
        ...event.preparation.messagesToSummarize,
        ...event.preparation.turnPrefixMessages,
      ];
      const key = sessionState.projectKey ?? projectKeyOf(ctx);
      const result = await rpc.call<{ summary?: string }>("ext.recordHandoff", {
        session_id:
          sessionState.sessionId === "ephemeral"
            ? sessionIdOf(ctx)
            : sessionState.sessionId,
        project_key: key,
        messages,
      });
      sessionState = recordCompactionHandoff(
        sessionState,
        result?.summary ?? null,
      );
    } catch (error) {
      log.warn("memory session_before_compact failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return undefined;
  });

  pi.on("session_compact_failed", async () => {
    sessionState = clearPendingHandoff(sessionState);
  });

  pi.on("session_shutdown", async () => {
    sessionState = shutdownSession(sessionState);
    rpc.close?.();
  });
}

export default function memoryExtension(pi: ExtensionAPI): void {
  createMemoryExtension(pi);
}
