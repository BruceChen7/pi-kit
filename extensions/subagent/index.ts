/**
 * subagent 扩展入口（Shell）。
 *
 * 职责：读盘拿 agent 文件、组装 profile、注册工具、把 core 的状态机结论
 * 落成真实副作用（起会话、发消息、刷 widget）。
 * 判断逻辑一律在 agents.ts / core.ts / rpc.ts，这里只编排。
 */

import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionFactory,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  createPublisher,
  isFreshEvent,
  isSnapshotRequest,
  readEvent,
  type SeenEvent,
  seenAfter,
  snapshotRequestChannel,
} from "../shared/event-protocol.ts";
import {
  PLAN_MODE_BADGE_CHANNEL,
  PLAN_MODE_STATUS_OWNER_CHANNEL,
  SUBAGENT_STATE_CHANNEL,
} from "../shared/internal-events.ts";
import { createLogger, resolveMinLogLevel } from "../shared/logger.ts";
import { uiHostProfile } from "../shared/rich-ui.ts";
import {
  getGlobalSettingsPath,
  loadGlobalSettings,
} from "../shared/settings.ts";
import {
  type StructuredPayload,
  structuredResult,
} from "../shared/structured-result.ts";
import {
  type AgentProfile,
  type AgentSource,
  BUILTIN_AGENTS,
  discoverProfiles,
  findProfile,
} from "./agents.ts";
import {
  activeRuns,
  admit,
  appendTranscript,
  clampToolsToParent,
  collectWaitResult,
  DEFAULT_MAX_CONCURRENT,
  deliveryFor,
  detachToBackground,
  displayTitle,
  eventToTranscriptLine,
  FOREGROUND_DETACH_MS,
  formatElapsed,
  isTerminal,
  type LooseAgentEvent,
  permissionsOfTools,
  progressLine,
  type RunStatus,
  recentTranscriptLines,
  renderDoctor,
  renderWaitResult,
  renderWidgetLines,
  type SubagentRun,
  type SubagentState,
  salvageFindings,
  selectWaitTargets,
  setStep,
  settle,
  statusLine,
  stop,
  type TerminalStatus,
  type Tone,
  toolStepLabel,
} from "./core.ts";
import {
  ledgerEntriesOf,
  type RestorableRun,
  RUN_LEDGER_ENTRY_TYPE,
  type RunLedgerEvent,
  renderUnsettled,
  restorableRunsFromLedger,
  toLedgerEntry,
  unsettledRuns,
} from "./ledger.ts";
import { observeRuns } from "./receipt.ts";
import {
  buildRunEvent,
  handleRpc,
  parseRpcRequest,
  RPC_EVENT_CHANNEL,
  RPC_REQUEST_CHANNEL,
  type RpcAction,
  rpcReplyChannel,
  rpcRunStatus,
  rpcRunSummary,
} from "./rpc.ts";
import {
  createRunTable,
  type LaunchContext,
  type SendMessageSink,
} from "./run-table.ts";
import {
  bootChildSession,
  type ChildCapabilities,
  disposeChild,
  steerChild,
} from "./session.ts";
import { deriveSettlement, settlementMessagesFrom } from "./settlement.ts";
import { sameSnapshot, snapshotOf } from "./state-snapshot.ts";
import { registerAgentsCommand } from "./ui.ts";
import { childUsageRecord } from "./usage.ts";

const WIDGET_KEY = "subagent";
const STATUS_KEY = "subagent";
/** 进度刷新周期。1s 太吵，5s 又看不出在动；2s 是肉眼连续与重绘量的折中。 */
const TICK_MS = 2_000;
/** `wait` 的默认上限：工具描述里的 timeoutMs 默认值写着 300000，两边同值。 */
const DEFAULT_WAIT_MS = 5 * 60_000;
/** 嵌套委派的最大深度；防止一个 agent 递归无限 spawn。 */
const MAX_SUBAGENT_DEPTH = 3;
const NESTED_DELEGATION_TOOLS: readonly string[] = [
  "subagent",
  "subagent_wait",
];
const AGENT_PARAM_DESCRIPTION =
  "Agent profile name: general (default), explore (read-only), reviewer (read-only). A nested child is clamped to the caller's tools when they are known, and read-only runs cannot delegate.";
const log = createLogger("subagent", { stderr: null });

const modelRefOf = (
  model: { provider?: string; id?: string } | undefined,
): string | undefined => {
  if (!model?.id) return undefined;
  return model.provider ? `${model.provider}/${model.id}` : model.id;
};

/**
 * 主工具只管生命周期（起、看、停）。`wait` 单独成一个工具、只给模型直调；
 * `doctor` 退回 `/subagent doctor` 命令 —— 诊断跟"跑 agent"不是一回事
 * （ADR-0002 D2/D3）。
 */
type SubagentAction = "run" | "list" | "status" | "stop";

const SUBAGENT_ACTIONS: readonly SubagentAction[] = [
  "run",
  "list",
  "status",
  "stop",
];

const parseAction = (raw: unknown): SubagentAction => {
  if (raw !== undefined && typeof raw !== "string") {
    throw new Error(`unknown action "${String(raw)}"`);
  }
  const normalized = (raw ?? "run").trim().toLowerCase();
  if (normalized === "") return "run";
  const matched = SUBAGENT_ACTIONS.find((action) => action === normalized);
  if (!matched) throw new Error(`unknown action "${normalized}"`);
  return matched;
};

export type SettledOutcome = {
  kind: "settled";
  runId: string;
  agent: string;
  status: TerminalStatus;
  text: string;
};

/**
 * 前台 run 跑满 `FOREGROUND_DETACH_MS` 还没结束：run 改走后台投递，
 * 主会话拿回控制权。tail 是最近几行 transcript，用来判断是继续等还是 stop。
 */
export type DetachedOutcome = {
  kind: "detached";
  runId: string;
  agent: string;
  elapsedMs: number;
  step: string | null;
  tail: string[];
};

/** `accepted` 只表示已受理（开跑或排队），不是终态；foreground 调用等到的可能是 `settled` 或 `detached`。 */
export type RunOutcome =
  | { kind: "accepted"; runId: string; agent: string }
  | SettledOutcome
  | DetachedOutcome;

export type SubagentRuntime = {
  readState: () => SubagentState;
  refreshWidget: () => void;
  loadProfiles: (cwd?: string) => Promise<{
    profiles: AgentProfile[];
    scannedDirs: string[];
  }>;
  run: (input: {
    agent?: string;
    task: string;
    background: boolean;
  }) => Promise<RunOutcome>;
  steer: (runId: string, text: string) => Promise<boolean>;
  stopRun: (runId: string, options?: { notify?: boolean }) => string;
  doctor: () => Promise<string[]>;
  waitFor: (runId: string) => Promise<SettledOutcome>;
};

async function readAgentDir(
  dir: string,
  source: AgentSource["source"],
): Promise<AgentSource[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }

  const sources: AgentSource[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".md")) continue;
    const path = join(dir, entry);
    try {
      const content = await readFile(path, "utf8");
      sources.push({ name: entry.slice(0, -3), content, source });
    } catch (error) {
      log.warn("agent file unreadable", {
        path,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return sources;
}

export function registerSubagent(pi: ExtensionAPI): SubagentRuntime {
  log.info("extension registered", { tool: "subagent" });
  const table = createRunTable();
  const mutate = (
    transition: (current: SubagentState) => SubagentState,
  ): void => {
    table.apply(transition(table.state()));
  };
  let lastContext: ExtensionToolContext | undefined;
  /** 跨扩展事件的实例与序号：reload 后 instanceId 变化，序号不跨实例比较。 */
  const events = createPublisher(`subagent-${randomUUID()}`);
  let seenStatusOwner: SeenEvent | undefined;
  let lastSnapshot: ReturnType<typeof snapshotOf> | undefined;
  /** 等待方只关心「有 run 终态了」，不关心是哪一条；醒来自己查 state。 */
  const settleWaiters = new Set<() => void>();
  const clearRunResources = (runId: string): void => {
    table.clearResources(runId);
  };
  let ticker: ReturnType<typeof setInterval> | undefined;
  /**
   * plan-mode 声明接管可见面后，本扩展只广播那段文字，不再写自己的 footer 段，
   * 否则同一个计数会在 widget 与 footer 上各出现一次。
   */
  let statusOwnedByPlanMode = false;
  /** refreshWidget 正在执行：期间收到的接管通知交给这次刷新收尾，避免同步回环。 */
  let refreshing = false;
  const maxConcurrent = DEFAULT_MAX_CONCURRENT;

  const projectDir = (cwd: string): string => join(cwd, ".pi", "agents");
  const userDir = (): string => join(homedir(), ".pi", "agent", "agents");

  const loadProfiles = async (cwd: string) => {
    const dirs = [
      { path: projectDir(cwd), source: "project" as const },
      { path: userDir(), source: "user" as const },
    ];
    const sources: AgentSource[] = [...BUILTIN_AGENTS];
    for (const dir of dirs) {
      sources.push(...(await readAgentDir(dir.path, dir.source)));
    }
    return {
      profiles: discoverProfiles(sources),
      scannedDirs: dirs.map((dir) => dir.path),
    };
  };

  /**
   * 宿主 ctx 在会话结束后会 stale，读它的任何字段（cwd / mode / hasUI / ui）都会抛
   * `assertActive()`。所有异步路径都从这里取 ctx，读不到就当作「没有宿主 UI」。
   *
   * pi 没有暴露 staleness 查询，所以只能探一个字段把它收敛成 undefined。
   */
  const liveContext = (): ExtensionToolContext | undefined => {
    const ctx = lastContext;
    if (!ctx) return undefined;
    try {
      return ctx.cwd === undefined ? undefined : ctx;
    } catch {
      return undefined;
    }
  };

  const setFooterStatus = (text: string | undefined): void => {
    try {
      const ui = liveContext()?.ui as
        | { setStatus?: (key: string, text: string | undefined) => void }
        | undefined;
      if (typeof ui?.setStatus !== "function") return;
      ui.setStatus(STATUS_KEY, text);
    } catch {
      // 非交互宿主没有 footer，忽略。
    }
  };

  /**
   * 把这段文字广播给 plan-mode：它会把内容并进自己的 widget / 状态行。
   * 广播同步返回，plan-mode 可能在本调用内就翻转接管状态。
   */
  const publishBadge = (text: string | undefined): void => {
    const ctx = liveContext();
    try {
      pi.events.emit(
        PLAN_MODE_BADGE_CHANNEL,
        events.next({
          type: "plan-mode.badge",
          cwd: ctx?.cwd ?? process.cwd(),
          key: STATUS_KEY,
          text: text ?? null,
          ctx,
        }),
      );
    } catch {
      // 没有订阅者不影响本会话。
    }
  };

  const stopTicker = (): void => {
    if (ticker !== undefined) {
      clearInterval(ticker);
      ticker = undefined;
    }
    setFooterStatus(undefined);
    publishBadge(undefined);
  };

  /** 一个 onUpdate 可能同时盯着多条 run，一次推送合成一行，别把工具行刷屏。 */
  const pushProgress = (now: number): void => {
    const byUpdate = new Map<AgentToolUpdateCallback, string[]>();
    for (const record of table.records()) {
      if (record.liveUpdate === undefined) continue;
      const line = progressLine(record.run, now);
      if (!line) continue;
      const lines = byUpdate.get(record.liveUpdate);
      if (lines) lines.push(line);
      else byUpdate.set(record.liveUpdate, [line]);
    }
    for (const [update, lines] of byUpdate) {
      try {
        update({
          content: [{ type: "text", text: lines.join("  ·  ") }],
          details: { action: "run", progress: true },
        });
      } catch (error) {
        log.debug("progress update failed", {
          runs: lines.length,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  const tick = (): void => {
    const now = Date.now();
    if (activeRuns(table.state()).length === 0) {
      stopTicker();
      return;
    }
    pushProgress(now);
    refreshWidget();
  };

  /** 有活跃 run 就保证 ticker 在跑，没有就停。重复调用无副作用。 */
  const syncTicker = (): void => {
    if (activeRuns(table.state()).length === 0) {
      stopTicker();
      return;
    }
    if (ticker !== undefined) return;
    ticker = setInterval(tick, TICK_MS);
    (ticker as { unref?: () => void }).unref?.();
  };

  /**
   * 折叠 chip 宿主只展开一次：widget 挂载时必须是区间行数，超过就只剩一个 chip。
   * 上限从宿主档案来，TUI 没有这条限制（返回 undefined = 全列）。
   */
  const widgetRowLimit = (ctx: ExtensionToolContext): number | undefined => {
    const window = uiHostProfile(ctx).widgets.autoExpandedLines;
    return window ? Math.max(0, window.max - 1) : undefined;
  };

  /**
   * widget、badge 与 footer 状态总是同一时刻、同一份状态，避免三处各写一套。
   *
   * 顺序有讲究：先广播（plan-mode 可能同步接管），再按最新的接管标记决定自己的
   * footer 要不要让位。
   */
  const refreshWidget = (): void => {
    const ctx = liveContext();
    const now = Date.now();
    // widget 刷新是 best-effort：非交互宿主没有 widget，theme.fg 遇到未知 token
    // 会抛，stale ctx 同理。不能让它从 launch 的 finally 里逃出去。
    try {
      if (ctx) {
        const theme = ctx.ui.theme;
        const colorize = uiHostProfile(ctx).themeColors
          ? (tone: Tone, text: string) => theme.fg(tone, text)
          : undefined;
        const lines = renderWidgetLines(table.state(), now, {
          maxRows: widgetRowLimit(ctx),
          colorize,
        });
        ctx.ui.setWidget(WIDGET_KEY, lines.length > 0 ? lines : undefined);
      }
    } catch {
      // 同上。
    }
    const status = statusLine(table.state(), now);
    refreshing = true;
    try {
      publishBadge(status);
      setFooterStatus(statusOwnedByPlanMode ? undefined : status);
    } finally {
      refreshing = false;
    }
    syncTicker();
    publishSnapshot();
  };

  const publishSnapshot = (force = false): void => {
    const snapshot = snapshotOf(table.runs());
    if (!force && sameSnapshot(lastSnapshot, snapshot)) return;
    lastSnapshot = snapshot;
    try {
      pi.events.emit(SUBAGENT_STATE_CHANNEL, events.next(snapshot));
    } catch (error) {
      log.warn("state snapshot publish failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** plan-mode 接管/释放可见面；翻转才重画，避免广播回环。 */
  const onStatusOwner = (raw: unknown): void => {
    const event = readEvent<{ active?: unknown }>(raw);
    if (event === undefined) return;
    if (!isFreshEvent(seenStatusOwner, event)) return;
    seenStatusOwner = seenAfter(seenStatusOwner, event);
    const active = event.payload.active;
    if (typeof active !== "boolean" || active === statusOwnedByPlanMode) return;
    statusOwnedByPlanMode = active;
    if (refreshing) return;
    refreshWidget();
  };

  const notifySettled = (): void => {
    for (const wake of settleWaiters) wake();
  };

  /** 只对真正终态的 run 出结果；非终态返回 undefined，让调用方继续等。 */
  const settledOutcome = (runId: string): SettledOutcome | undefined => {
    const run = table.run(runId);
    if (!run || !isTerminal(run.status)) return undefined;
    return {
      kind: "settled",
      runId,
      agent: run.agent,
      status: run.status,
      text: run.resultText ?? run.error ?? "",
    };
  };

  /** 等待结束后的读法：run 还在就读终态，消失就按 stopped 收敛（会话重置）。 */
  const outcomeAfterWait = (runId: string): SettledOutcome =>
    settledOutcome(runId) ?? {
      kind: "settled",
      runId,
      agent: table.run(runId)?.agent ?? "unknown",
      status: "stopped",
      text: "",
    };

  /**
   * 等这些 run 全部终态或消失（会话重置会让 run 消失）。
   * 返回是否超时；abort 抛错。
   * 超时与 abort 都在 cleanup 里摘掉唤醒器，不会留在 settleWaiters 里泄漏。
   */
  const waitUntilSettled = (
    runIds: readonly string[],
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<boolean> =>
    new Promise<boolean>((resolve, reject) => {
      const allSettled = (): boolean =>
        runIds.every((runId) => {
          const run = table.run(runId);
          return !run || isTerminal(run.status);
        });

      if (allSettled()) {
        resolve(false);
        return;
      }
      if (options.signal?.aborted) {
        reject(new Error("subagent wait cancelled"));
        return;
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        settleWaiters.delete(wake);
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const wake = (): void => {
        if (!allSettled()) return;
        cleanup();
        resolve(false);
      };
      const onAbort = (): void => {
        cleanup();
        reject(new Error("subagent wait cancelled"));
      };

      settleWaiters.add(wake);
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          cleanup();
          resolve(true);
        }, options.timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });

  /** 终态的广播：唤醒 waiter、发事件。同一个 run 只做一次。 */
  const publishSettled = (runId: string): boolean => {
    const record = table.record(runId);
    if (!record || record.delivered) return false;
    const run = record.run;
    if (!isTerminal(run.status)) return false;

    record.delivered = true;
    notifySettled();
    emitEvent("settled", run);
    return true;
  };

  /**
   * 后台 run 的正文送回主会话。
   * 父自己调 `stop` 时不走这条路：正文已经在 tool result 里，再发一条就是重复。
   */
  const sendResult = (runId: string): void => {
    const record = table.record(runId);
    const run = record?.run;
    const outcome = settledOutcome(runId);
    if (!record || !run || !outcome) return;
    if (!run.background || record.awaited) return;

    const header =
      run.status === "done"
        ? `subagent ${run.agent} (${run.runId}) finished`
        : `subagent ${run.agent} (${run.runId}) ${run.status}`;
    const delivery = deliveryFor(run);
    if (!delivery.deliver) {
      log.warn("intermediate answer not delivered", {
        runId,
        agent: run.agent,
        reason: delivery.reason,
      });
      return;
    }
    const body = delivery.body;
    const message = {
      customType: "subagent:result",
      content: [{ type: "text" as const, text: `${header}\n\n${body}` }],
      display: false,
      details: { runId: run.runId, agent: run.agent, status: run.status },
    };
    try {
      const sink = record.deliverySink;
      if (sink) sink(message, { triggerTurn: true });
      else pi.sendMessage(message, { triggerTurn: true });
      record.injected = true;
    } catch (error) {
      log.error("result delivery failed", {
        runId,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const deliver = (runId: string): void => {
    if (!publishSettled(runId)) return;
    sendResult(runId);
  };

  const emitEvent = (
    event: "started" | "settled" | "steered",
    run: { runId: string; agent: string; status?: RunStatus } | undefined,
  ): void => {
    if (!run) return;
    try {
      pi.events.emit(
        RPC_EVENT_CHANNEL,
        buildRunEvent({
          event,
          runId: run.runId,
          agent: run.agent,
          status: run.status,
        }),
      );
    } catch (error) {
      log.warn("event emit failed", {
        event,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const applyRpcAction = (action: RpcAction): void => {
    if (action.kind === "run") {
      void runTask({
        agent: action.agent,
        task: action.task,
        title: action.title,
        background: action.background,
      }).catch((error: unknown) =>
        log.warn("rpc run rejected", {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    if (action.kind === "stop") {
      stopRun(action.runId);
      return;
    }
    if (action.kind === "retry") {
      const parentRecord =
        action.parentRunId === undefined
          ? undefined
          : table.record(action.parentRunId);
      const parentLaunch = parentRecord?.launchContext;
      const parentSink = parentRecord?.childSender;
      void runTask({
        agent: action.agent,
        task: action.task,
        ...(action.title === undefined ? {} : { title: action.title }),
        background: action.background,
        runId: action.newRunId,
        retryOf: action.runId,
        ...(action.parentRunId === undefined
          ? {}
          : { parentRunId: action.parentRunId }),
        ...(action.depth === undefined ? {} : { depth: action.depth }),
        ...(action.parentTools === undefined
          ? {}
          : { parentTools: action.parentTools }),
        ...(action.parentHasMcp === undefined
          ? {}
          : { parentHasMcp: action.parentHasMcp }),
        ...(parentLaunch === undefined
          ? {}
          : {
              parentModel: parentLaunch.parentModel,
              parentThinking: parentLaunch.parentThinking,
              cwd: parentLaunch.cwd,
              modelRegistry: parentLaunch.modelRegistry,
              ...(parentLaunch.rootSessionId === undefined
                ? {}
                : { rootSessionId: parentLaunch.rootSessionId }),
            }),
        ...(parentSink === undefined ? {} : { deliverySink: parentSink }),
      }).catch((error: unknown) =>
        log.warn("rpc retry rejected", {
          runId: action.runId,
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    void steer(action.runId, action.text).catch((error: unknown) =>
      log.warn("rpc steer failed", {
        runId: action.runId,
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
  };

  const onRpcRequest = (raw: unknown): void => {
    const parsed = parseRpcRequest(raw);
    if (parsed.kind === "error") {
      log.debug("rpc rejected", { id: parsed.id, reason: parsed.error });
      if (parsed.id) {
        try {
          pi.events.emit(rpcReplyChannel(parsed.id), {
            version: 1,
            id: parsed.id,
            ok: false,
            error: parsed.error,
          });
        } catch {
          // 没有订阅者时 emit 失败不影响本会话。
        }
      }
      return;
    }

    const outcome = handleRpc(
      table.state(),
      parsed.request,
      parsed.request.method === "retry"
        ? { newRunId: randomUUID().slice(0, 8) }
        : undefined,
    );
    log.debug("rpc handled", {
      method: parsed.request.method,
      ok: outcome.reply.ok,
    });
    try {
      pi.events.emit(rpcReplyChannel(parsed.request.id), outcome.reply);
    } catch {
      // 同上。
    }
    if (outcome.action) applyRpcAction(outcome.action);
  };

  const readParentTools = (): string[] => {
    try {
      return [...pi.getActiveTools()];
    } catch {
      return [];
    }
  };

  const sessionIdOf = (
    ctx: { sessionManager?: unknown } | undefined,
  ): string | undefined => {
    try {
      const manager = ctx?.sessionManager as
        | { getSessionId?: () => unknown }
        | undefined;
      const id = manager?.getSessionId?.();
      return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
    } catch {
      return undefined;
    }
  };

  const readParentMcp = (): boolean => {
    try {
      return pi.getAllTools().some((tool) => tool.name.startsWith("mcp__"));
    } catch {
      return false;
    }
  };

  const readSessionEntries = (
    ctx: { sessionManager?: unknown } | undefined,
  ): readonly unknown[] => {
    try {
      const manager = ctx?.sessionManager as
        | { getBranch?: () => unknown[]; getEntries?: () => unknown[] }
        | undefined;
      return typeof manager?.getBranch === "function"
        ? manager.getBranch()
        : (manager?.getEntries?.() ?? []);
    } catch (error) {
      log.warn("run ledger unreadable", {
        reason: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  };

  /**
   * codemode 跟随父会话；MCP 默认不给子会话，profile 写 `mcp: inherit` 才跟随。
   * 嵌套委派时传入派生者的真实工具表，而不是读本扩展所在父会话的那一份。
   */
  const resolveCapabilities = (
    profile: AgentProfile,
    parentTools: readonly string[] = readParentTools(),
    parentMcp: boolean = readParentMcp(),
  ): ChildCapabilities => {
    const mcp = profile.mcp === "inherit" && parentMcp;
    return {
      // MCP 工具的默认 exposure 是 codemode，没有 codemode 就摸不到；子会话真的
      // 连了服务器才需要它，否则 codemode 只跟父会话自己的激活状态走。
      codemode: profile.codemode ?? (parentTools.includes("codemode") || mcp),
      mcp,
    };
  };

  /**
   * 恢复只到"重跑或放弃"：`SessionManager.inMemory` 意味着子会话内容随进程没了，
   * 假装续跑只会骗人。所以这里只把上次没结算的 run 报出来（ADR-0002 D4）。
   */
  const reportUnsettledRuns = (ctx: {
    hasUI?: boolean;
    ui?: {
      notify: (text: string, level?: "info" | "warning" | "error") => void;
    };
    sessionManager?: unknown;
  }): void => {
    const open = unsettledRuns(ledgerEntriesOf(readSessionEntries(ctx)));
    if (open.length === 0) return;

    const text = renderUnsettled(open);
    log.warn("unsettled runs from a previous session", {
      runIds: open.map((run) => run.runId),
    });
    if (ctx.hasUI) ctx.ui?.notify(text, "warning");
  };

  // 重启时不把 state 清零：从 ledger 重建终态 run，重启前派出的 run 在
  // status/wait 里读到 stopped/done，而不是 unknown run。正文不在 ledger 里，
  // stopped 的只说明结果已无法恢复（子会话已随上个进程消失）。
  const toRestoredRun = (run: RestorableRun): SubagentRun => ({
    runId: run.runId,
    agent: run.agent,
    task: run.task,
    ...(run.title === undefined ? {} : { title: run.title }),
    status: run.status,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    step: null,
    lastEventAt: run.endedAt,
    transcript: [],
    background: true,
    ...(run.status === "stopped"
      ? {
          resultText:
            "This run stopped before its result was delivered and the child session is gone (previous session ended). Re-run the task if you still need it; there is nothing to steer or resume.",
        }
      : {}),
    ...(run.status === "failed"
      ? {
          error:
            "This run failed in a previous session; no error detail was persisted.",
        }
      : {}),
  });

  const stateFromLedger = (
    ctx: { sessionManager?: unknown } | undefined,
  ): SubagentState => ({
    runs: restorableRunsFromLedger(
      ledgerEntriesOf(readSessionEntries(ctx)),
    ).map(toRestoredRun),
  });

  const recordRun = (
    runId: string,
    event: RunLedgerEvent,
    extra: { resultChars?: number } = {},
  ): void => {
    const run = table.run(runId);
    if (!run) return;
    try {
      pi.appendEntry(
        RUN_LEDGER_ENTRY_TYPE,
        toLedgerEntry({
          runId,
          event,
          agent: run.agent,
          task: run.task,
          title: run.title,
          at: Date.now(),
          ...extra,
        }),
      );
    } catch (error) {
      log.warn("run ledger append failed", {
        runId,
        event,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /**
   * 子会话的 token 与花费不进父会话的 messages，pi 1.8.0 起由
   * `pi.appendUsage()` 单独记账，footer 的 cost 与 `/session` 才算得上子代理开销。
   *
   * 放在 finally：失败、超时、被 stop 的 run 也已经烧了 token。
   * 记账失败不能把 dispose 带崩，所以自己吞掉并记日志。
   */
  const reportChildUsage = (
    session: AgentSession,
    agent: string,
    runId: string,
  ): void => {
    const record = childUsageRecord({
      stats: session.getSessionStats(),
      provider: session.model?.provider,
      model: session.model?.id,
      note: `${agent} (${runId})`,
    });
    if (!record) return;

    try {
      pi.appendUsage(record);
    } catch (error) {
      log.warn("append child usage failed", {
        runId,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const launch = async (runId: string): Promise<void> => {
    const run = table.run(runId);
    if (!run) return;
    const isLiveRun = (): boolean => {
      const current = table.run(runId);
      return current !== undefined && !isTerminal(current.status);
    };
    const failRunIfLive = (reason: string): boolean => {
      if (!isLiveRun()) return false;
      mutate((current) =>
        settle(
          current,
          { runId, status: "failed", error: reason },
          maxConcurrent,
          Date.now(),
        ),
      );
      recordRun(runId, "failed");
      return true;
    };

    const ctx = liveContext();
    const launchContext = table.record(runId)?.launchContext;
    const cwd = launchContext?.cwd ?? ctx?.cwd ?? process.cwd();
    const { profiles } = await loadProfiles(cwd);
    if (!isLiveRun()) {
      log.debug("launch skipped after stop", { runId });
      refreshWidget();
      deliver(runId);
      clearRunResources(runId);
      pump();
      return;
    }
    const profile =
      findProfile(profiles, run.agent) ?? findProfile(profiles, "general");

    if (!profile) {
      const reason = `unknown agent "${run.agent}"`;
      if (failRunIfLive(reason))
        log.error("profile missing at launch", { runId, agent: run.agent });
      refreshWidget();
      deliver(runId);
      clearRunResources(runId);
      return;
    }

    const parentTools = run.parentTools ?? readParentTools();
    const parentHasMcp =
      run.parentMcp ?? run.parentCapabilities?.network ?? readParentMcp();
    const capabilities = resolveCapabilities(
      profile,
      parentTools,
      parentHasMcp,
    );
    const depth = run.depth ?? 0;
    const effectiveTools = run.tools ?? profile.tools;
    const nestedFactory =
      depth < MAX_SUBAGENT_DEPTH &&
      NESTED_DELEGATION_TOOLS.some((tool) => effectiveTools.includes(tool))
        ? createNestedExtension(runId, depth)
        : undefined;

    log.info("boot child", {
      runId,
      agent: profile.name,
      tools: effectiveTools,
      model: run.model ?? profile.model ?? "(inherit)",
      thinking: run.thinking ?? profile.thinking ?? "(inherit)",
      codemode: capabilities.codemode,
      mcp: capabilities.mcp,
      depth,
      cwd,
    });

    const modelRegistry = launchContext?.modelRegistry ?? ctx?.modelRegistry;
    const parentModel = launchContext?.parentModel ?? ctx?.model;
    const parentThinking = launchContext?.parentThinking ?? ctx?.thinkingLevel;
    const rootSessionId = launchContext?.rootSessionId ?? sessionIdOf(ctx);
    let session: AgentSession;
    try {
      const boot = await bootChildSession({
        profile,
        cwd,
        parentModel,
        parentThinking,
        capabilities,
        tools: effectiveTools,
        ...(nestedFactory === undefined
          ? {}
          : { extraExtensionFactories: [nestedFactory] }),
        modelRegistry,
        ...(rootSessionId === undefined ? {} : { rootSessionId }),
        resolveProviderConfig: (provider) =>
          modelRegistry?.getRegisteredProviderConfig?.(provider),
      });
      session = boot.session;
      if (boot.modelWarning) {
        log.warn("model fallback", { runId, warning: boot.modelWarning });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (failRunIfLive(reason)) {
        log.error("boot failed", { runId, agent: profile.name, reason });
      } else {
        log.debug("boot failed after stop", { runId, reason });
      }
      refreshWidget();
      deliver(runId);
      clearRunResources(runId);
      return;
    }

    const record = table.record(runId);
    if (record) record.session = session;

    try {
      if (!isLiveRun()) {
        log.debug("child launch skipped after stop", { runId });
        return;
      }
      session.subscribe((event) => {
        const line = eventToTranscriptLine(
          event as LooseAgentEvent,
          Date.now(),
        );
        if (!line) return;
        mutate((current) => appendTranscript(current, runId, line));
        if (line.role === "tool") {
          // widget 的一步带目标(read 的路径/bash 命令首行)；transcript 行仍只记工具名。
          const step = toolStepLabel(event, cwd);
          if (step !== null) mutate((current) => setStep(current, runId, step));
        }
        refreshWidget();
      });
      await session.prompt(run.task);
      if (!isLiveRun()) {
        log.debug("child settled after stop", { runId });
        return;
      }
      const settlement = deriveSettlement({
        messages: settlementMessagesFrom(session.messages),
        obligations: [],
      });
      log.debug("child settled", {
        runId,
        chars: settlement.text.length,
        status: settlement.status,
      });
      mutate((current) =>
        settle(
          current,
          {
            runId,
            status:
              settlement.status === "intermediate" ? "intermediate" : "done",
            resultText: settlement.text,
          },
          maxConcurrent,
          Date.now(),
        ),
      );
      recordRun(
        runId,
        settlement.status === "intermediate" ? "intermediate" : "settled",
        { resultChars: settlement.text.length },
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (!failRunIfLive(reason)) {
        log.debug("child error after stop", { runId, reason });
        return;
      }
      log.error("child failed", { runId, agent: profile.name, reason });
    } finally {
      reportChildUsage(session, run.agent, run.runId);
      const current = table.record(runId);
      if (current) current.session = undefined;
      disposeChild(session);
      refreshWidget();
      deliver(runId);
      for (const child of table.runs()) {
        if (child.parentRunId === runId && !isTerminal(child.status)) {
          stopRun(child.runId, { notify: false });
          clearRunResources(child.runId);
        }
      }
      clearRunResources(runId);
      pump();
    }
  };

  const pump = (): void => {
    for (const record of table.records()) {
      const run = record.run;
      if (run.status !== "running" || record.inflight) continue;
      record.inflight = true;
      void launch(run.runId).finally(() => {
        const latest = table.record(run.runId);
        if (latest) latest.inflight = false;
      });
    }
  };

  const waitFor = async (runId: string): Promise<SettledOutcome> => {
    await waitUntilSettled([runId]);
    return outcomeAfterWait(runId);
  };

  const runTask = async (input: {
    agent?: string;
    task: string;
    title?: string;
    background: boolean;
    runId?: string;
    retryOf?: string;
    parentRunId?: string;
    depth?: number;
    parentTools?: readonly string[];
    parentHasMcp?: boolean;
    parentModel?: ExtensionToolContext["model"];
    parentThinking?: ExtensionToolContext["thinkingLevel"];
    cwd?: string;
    context?: ExtensionToolContext;
    modelRegistry?: ExtensionToolContext["modelRegistry"];
    rootSessionId?: string;
    deliverySink?: SendMessageSink;
    /** 拿到 runId 的时机早于 run 结束，foreground 调用靠它绑定 onUpdate。 */
    onRunId?: (runId: string) => void;
  }): Promise<RunOutcome> => {
    const context = input.context ?? lastContext;
    const rootSessionId = input.rootSessionId ?? sessionIdOf(context);
    const cwd = input.cwd ?? context?.cwd ?? process.cwd();
    const { profiles } = await loadProfiles(cwd);
    const name = input.agent?.trim() || "general";
    const profile = findProfile(profiles, name);

    if (!profile) {
      log.warn("unknown agent requested", { agent: name });
      throw new Error(
        `unknown agent "${name}". Available: ${profiles.map((p) => p.name).join(", ")}`,
      );
    }

    const parentTools =
      input.parentTools === undefined
        ? readParentTools()
        : [...input.parentTools];
    const parentHasMcp = input.parentHasMcp ?? readParentMcp();
    const capabilities = resolveCapabilities(
      profile,
      parentTools,
      parentHasMcp,
    );
    const depth = input.depth ?? 0;
    const effectiveTools = clampToolsToParent(
      profile.tools,
      parentTools,
    ).filter((tool) => !NESTED_DELEGATION_TOOLS.includes(tool));
    const basePermissions = permissionsOfTools(
      effectiveTools,
      capabilities.mcp,
    );
    if (depth < MAX_SUBAGENT_DEPTH && basePermissions.scope === "read-write") {
      for (const nestedTool of NESTED_DELEGATION_TOOLS) {
        if (parentTools.includes(nestedTool)) effectiveTools.push(nestedTool);
      }
    }
    const parentPermissions = permissionsOfTools(parentTools, parentHasMcp);
    const permissions = permissionsOfTools(effectiveTools, capabilities.mcp);
    const parentModel = input.parentModel ?? context?.model;
    const parentThinking = input.parentThinking ?? context?.thinkingLevel;
    const modelRegistry = input.modelRegistry ?? context?.modelRegistry;
    const model = profile.model ?? modelRefOf(parentModel);
    const thinking = profile.thinking ?? parentThinking;
    const runId = input.runId ?? randomUUID().slice(0, 8);
    const launchContext: LaunchContext = {
      cwd,
      ...(parentModel === undefined ? {} : { parentModel }),
      ...(parentThinking === undefined ? {} : { parentThinking }),
      ...(modelRegistry === undefined ? {} : { modelRegistry }),
      ...(rootSessionId === undefined ? {} : { rootSessionId }),
    };
    const admitted = admit(
      table.state(),
      {
        runId,
        agent: profile.name,
        task: input.task,
        title: input.title,
        background: input.background,
        tools: effectiveTools,
        scope: permissions.scope,
        capabilities: permissions.capabilities,
        parentTools,
        parentMcp: parentHasMcp,
        parentScope: parentPermissions.scope,
        parentCapabilities: parentPermissions.capabilities,
        ...(model === undefined ? {} : { model }),
        ...(thinking === undefined ? {} : { thinking }),
        ...(input.parentRunId === undefined
          ? {}
          : { parentRunId: input.parentRunId }),
        ...(input.retryOf === undefined ? {} : { retryOf: input.retryOf }),
        depth,
      },
      maxConcurrent,
      Date.now(),
    );
    table.apply(admitted.state);
    const admittedRecord = table.record(runId);
    if (admittedRecord) {
      admittedRecord.launchContext = launchContext;
      if (input.deliverySink) admittedRecord.deliverySink = input.deliverySink;
    }
    recordRun(runId, "start");
    input.onRunId?.(runId);
    log.debug("admit", {
      runId,
      agent: profile.name,
      outcome: admitted.outcome,
    });
    refreshWidget();
    emitEvent("started", table.run(runId));
    pump();

    if (input.background) {
      return { kind: "accepted", runId, agent: profile.name };
    }

    // 前台不是「等到死」：跑满 FOREGROUND_DETACH_MS 就转后台，把控制权交回主会话。
    // 子会话不中断，settle 时走 deliver() → sendMessage({triggerTurn:true})。
    const timedOut = await waitUntilSettled([runId], {
      timeoutMs: FOREGROUND_DETACH_MS,
    });
    if (!timedOut) return outcomeAfterWait(runId);

    // 超时这一拍 run 可能刚 settle：先复查。终态就按正常结论返回，
    // 否则标了 background 的那条结果会被 deliver 再投递一次。
    const live = table.run(runId);
    if (!live || isTerminal(live.status)) return outcomeAfterWait(runId);

    table.apply(detachToBackground(table.state(), runId));
    refreshWidget();
    const elapsedMs = Date.now() - live.startedAt;
    const tail = recentTranscriptLines(live);
    lastContext?.ui.notify?.(
      `subagent ${profile.name} (${runId}) 已跑 ${formatElapsed(elapsedMs)}，已转后台；结果会作为消息送达。`,
      "info",
    );
    log.info("foreground run detached", { runId, elapsedMs });
    return {
      kind: "detached",
      runId,
      agent: profile.name,
      elapsedMs,
      step: live.step,
      tail,
    };
  };

  /**
   * 子会话里注册的嵌套委派工具：和主工具同一套 RPC/状态机，只是把
   * `parentRunId` 挂到派生它的 run 上，结果通过 childPi 送回那个子会话。
   */
  function createNestedExtension(
    parentRunId: string,
    depth: number,
  ): ExtensionFactory {
    return (childPi: ExtensionAPI): void => {
      const sender: SendMessageSink = (message, options) =>
        childPi.sendMessage(message, options);
      const parentRecord = table.record(parentRunId);
      if (parentRecord) parentRecord.childSender = sender;
      const childTools = (): string[] => {
        try {
          return [...childPi.getActiveTools()];
        } catch {
          return [];
        }
      };
      const childHasMcp = (): boolean => {
        try {
          return childPi
            .getAllTools()
            .some((tool) => tool.name.startsWith("mcp__"));
        } catch {
          return false;
        }
      };
      const owns = (runId: string): boolean => {
        let current = table.run(runId);
        const seen = new Set<string>();
        while (
          current !== undefined &&
          current.parentRunId !== undefined &&
          !seen.has(current.runId)
        ) {
          if (current.parentRunId === parentRunId) return true;
          seen.add(current.runId);
          current = table.run(current.parentRunId);
        }
        return false;
      };
      const ownedRuns = (activeOnly: boolean) =>
        table
          .runs()
          .filter(
            (run) =>
              owns(run.runId) && (!activeOnly || !isTerminal(run.status)),
          );

      const parameters = Type.Object({
        action: Type.Optional(
          StringEnum(SUBAGENT_ACTIONS, {
            description: "run (default) | list | status | stop",
          }),
        ),
        agent: Type.Optional(
          Type.String({ description: AGENT_PARAM_DESCRIPTION }),
        ),
        task: Type.Optional(
          Type.String({ description: "Self-contained task for the child." }),
        ),
        background: Type.Optional(
          Type.Boolean({
            description: "Run in the background. Default: true.",
          }),
        ),
        runId: Type.Optional(
          Type.String({ description: "Run id, for status and stop." }),
        ),
      });

      childPi.registerTool({
        name: "subagent",
        label: "Subagent",
        description:
          "Delegate work to a nested child agent with its own isolated context. Actions: run (default) | list | status | stop.",
        parameters,
        execute: async (
          _toolCallId,
          params,
          _signal,
          onUpdate,
          ctx,
        ): Promise<AgentToolResult<StructuredPayload>> => {
          const action = parseAction(params.action);
          switch (action) {
            case "list": {
              const live = ownedRuns(false);
              const text =
                live.length === 0
                  ? "no nested subagent runs"
                  : live
                      .map(
                        (run) =>
                          `${run.runId} ${run.agent} ${run.status}${run.step ? ` · ${run.step}` : ""}`,
                      )
                      .join("\n");
              return structuredResult(text, {
                action,
                runs: live.map((run) => rpcRunSummary(run)),
                receipt: observeRuns(live),
              });
            }

            case "status": {
              const runId = params.runId?.trim();
              if (!runId) throw new Error("status requires runId");
              if (!owns(runId)) throw new Error(`unknown run "${runId}"`);
              const run = table.run(runId);
              if (!run) throw new Error(`unknown run "${runId}"`);
              return structuredResult(
                `${run.runId} ${run.agent} ${run.status}${run.resultText ? `\n${run.resultText}` : ""}`,
                { action, ...rpcRunStatus(run), receipt: observeRuns([run]) },
              );
            }

            case "stop": {
              const runId = params.runId?.trim();
              if (!runId) throw new Error("stop requires runId");
              if (!owns(runId)) throw new Error(`unknown run "${runId}"`);
              const findings = stopRun(runId, { notify: false });
              const run = table.run(runId);
              const head = `stopped ${runId} (${run?.status ?? "unknown"})`;
              return structuredResult(
                findings ? `${head}\n\n${findings}` : head,
                {
                  action,
                  runId,
                  status: run?.status ?? null,
                  findings,
                  receipt: observeRuns(run === undefined ? [] : [run]),
                },
              );
            }

            case "run": {
              const task = params.task?.trim();
              if (!task) throw new Error("run requires task");
              const background = params.background ?? true;
              let startedRunId: string | undefined;
              let outcome: RunOutcome;
              try {
                outcome = await runTask({
                  agent: params.agent,
                  task,
                  background,
                  parentRunId,
                  depth: depth + 1,
                  parentTools: childTools(),
                  parentHasMcp: childHasMcp(),
                  parentModel: ctx.model,
                  parentThinking: ctx.thinkingLevel,
                  cwd: ctx.cwd,
                  context: ctx,
                  ...(parentRecord?.launchContext?.rootSessionId === undefined
                    ? {}
                    : {
                        rootSessionId: parentRecord.launchContext.rootSessionId,
                      }),
                  deliverySink: sender,
                  onRunId: (runId) => {
                    startedRunId = runId;
                    if (onUpdate && !background) {
                      const record = table.record(runId);
                      if (record) record.liveUpdate = onUpdate;
                    }
                  },
                });
              } finally {
                if (startedRunId) {
                  const record = table.record(startedRunId);
                  if (record) record.liveUpdate = undefined;
                }
              }

              if (outcome.kind === "settled" && outcome.status === "failed") {
                throw new Error(
                  outcome.text || `subagent ${outcome.runId} failed`,
                );
              }

              if (outcome.kind === "detached") {
                return structuredResult(
                  `subagent ${outcome.agent} (${outcome.runId}) still running after ${formatElapsed(outcome.elapsedMs)}; moved to the background.`,
                  {
                    action,
                    runId: outcome.runId,
                    agent: outcome.agent,
                    status: null,
                    detached: true,
                    elapsedMs: outcome.elapsedMs,
                    step: outcome.step,
                    resultText: "",
                    receipt: observeRuns(
                      [table.run(outcome.runId)].flatMap((run) =>
                        run === undefined ? [] : [run],
                      ),
                    ),
                  },
                );
              }

              const text =
                outcome.kind !== "settled"
                  ? `subagent ${outcome.agent} (${outcome.runId}) started in the background`
                  : outcome.status === "intermediate"
                    ? `subagent ${outcome.agent} (${outcome.runId}) stopped with an intermediate answer, which is not a result.\n\n${outcome.text.trim()}`
                    : outcome.text.trim() ||
                      `subagent ${outcome.agent} (${outcome.runId}) ${outcome.status}`;

              return structuredResult(text, {
                action,
                runId: outcome.runId,
                agent: outcome.agent,
                status: outcome.kind === "settled" ? outcome.status : null,
                resultText: outcome.kind === "settled" ? outcome.text : "",
                receipt: observeRuns(
                  [table.run(outcome.runId)].flatMap((run) =>
                    run === undefined ? [] : [run],
                  ),
                ),
              });
            }

            default: {
              const unhandled: never = action;
              throw new Error(`unhandled action ${String(unhandled)}`);
            }
          }
        },
      });

      childPi.registerTool({
        name: "subagent_wait",
        label: "Wait for subagents",
        description:
          "Block until nested subagent runs settle (or the timeout passes), and return their results.",
        exposure: "model-only",
        parameters: Type.Object({
          runIds: Type.Optional(
            Type.Array(Type.String(), {
              description:
                "Run ids to wait for. Omit to wait for every active nested run.",
            }),
          ),
          timeoutMs: Type.Optional(
            Type.Number({
              description: "How long wait blocks. Default 300000.",
            }),
          ),
        }),
        execute: async (
          _toolCallId,
          params,
          signal,
          onUpdate,
          _ctx,
        ): Promise<AgentToolResult<StructuredPayload>> => {
          const requested = params.runIds?.length ? params.runIds : undefined;
          const unknown = (requested ?? []).filter((runId) => !owns(runId));
          if (unknown.length > 0) {
            throw new Error(`unknown run "${unknown.join('", "')}"`);
          }
          const runIds =
            requested === undefined
              ? ownedRuns(true).map((run) => run.runId)
              : [...new Set(requested)];
          if (runIds.length === 0) {
            return structuredResult("no subagent runs to wait for", {
              action: "wait",
              runs: [],
              timedOut: false,
              receipt: observeRuns([]),
            });
          }
          for (const runId of runIds) {
            const record = table.record(runId);
            if (!record) continue;
            record.awaited = true;
            if (onUpdate) record.liveUpdate = onUpdate;
          }
          let timedOut: boolean;
          try {
            timedOut = await waitUntilSettled(runIds, {
              timeoutMs: params.timeoutMs ?? DEFAULT_WAIT_MS,
              signal,
            });
          } finally {
            for (const runId of runIds) {
              const record = table.record(runId);
              if (!record) continue;
              record.liveUpdate = undefined;
              if (!isTerminal(record.run.status)) record.awaited = false;
            }
          }
          const result = collectWaitResult(
            table.state(),
            runIds,
            timedOut,
            Date.now(),
          );
          return structuredResult(renderWaitResult(result), {
            action: "wait",
            runs: result.runs,
            timedOut,
            receipt: observeRuns(
              runIds.flatMap((runId) => {
                const run = table.run(runId);
                return run === undefined ? [] : [run];
              }),
            ),
          });
        },
      });
    };
  }

  const steer = async (runId: string, text: string): Promise<boolean> => {
    const record = table.record(runId);
    const run = record?.run;
    const session = record?.session;
    if (!run || !session || isTerminal(run.status)) {
      log.info("steer rejected", {
        runId,
        reason: run ? "no live session" : "unknown run",
      });
      return false;
    }
    log.info("steer delivered", { runId, chars: text.trim().length });
    emitEvent("steered", run);
    return steerChild(session, text);
  };

  /**
   * 停掉一个 run，并把子会话里已经攒下的现场打捞出来交回主会话。
   *
   * 打捞必须在 abort 之前：abort 之后 messages 虽然还在，但最后一步工具已经断了，
   * 从这里读更接近它停下时的真实状态。`notify: false` 给父级自己调 stop 的场景用——
   * 正文直接进 tool result，不再另发一条 `subagent:result` 消息。
   */
  const stopRun = (
    runId: string,
    options: { notify?: boolean } = {},
  ): string => {
    const initial = table.run(runId);
    if (!initial) return "";

    for (const child of table.runs()) {
      if (child.parentRunId === runId && !isTerminal(child.status)) {
        stopRun(child.runId, { notify: false });
        clearRunResources(child.runId);
      }
    }
    const run = table.run(runId);
    if (!run) return "";

    if (isTerminal(run.status)) {
      // 已经收敛的 run 只补一次广播；结果保持它自己那份，别用打捞覆盖。
      if (publishSettled(runId) && options.notify !== false) sendResult(runId);
      return run.resultText ?? "";
    }

    const current = run;

    const session = table.record(runId)?.session;
    const findings = session
      ? salvageFindings({
          messages: session.messages,
          elapsedMs: Date.now() - current.startedAt,
          step: current.step,
        })
      : "";

    if (session) void session.abort().catch(() => undefined);
    recordRun(runId, "stopped");
    mutate((current) =>
      stop(current, runId, maxConcurrent, Date.now(), findings),
    );
    refreshWidget();
    if (publishSettled(runId) && options.notify !== false) sendResult(runId);
    clearRunResources(runId);
    pump();
    return findings;
  };

  type DoctorContext = {
    cwd: string;
    mode?: string;
    hasUI?: boolean;
    model?: { id?: string };
    thinkingLevel?: string;
  };

  const doctor = async (ctx: DoctorContext | undefined): Promise<string[]> => {
    const cwd = ctx?.cwd ?? process.cwd();
    const { profiles, scannedDirs } = await loadProfiles(cwd);
    return renderDoctor({
      scannedDirs,
      profiles,
      maxConcurrent,
      hostKind: ctx?.mode ?? "unknown",
      customPanels: ctx?.hasUI ?? false,
      parentModel: ctx?.model?.id ?? "",
      parentThinking: ctx?.thinkingLevel ?? "",
      cwd,
      logLevel: resolveMinLogLevel(loadGlobalSettings().global, "subagent"),
      logConfigPath: getGlobalSettingsPath(),
    });
  };

  const describeRun = (runId: string): string => {
    const run = table.run(runId);
    if (!run) return `unknown run "${runId}"`;
    const title = displayTitle(run);
    const titlePart = title === "" ? "" : ` · ${title}`;
    const tail = run.step ? ` · ${run.step}` : "";
    return `${run.runId} ${run.agent} ${run.status}${titlePart}${tail}`;
  };

  const waitForRuns = async (
    params: { runIds?: string[]; timeoutMs?: number },
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<StructuredPayload> | undefined,
  ): Promise<AgentToolResult<StructuredPayload>> => {
    const requested = params.runIds?.length ? params.runIds : undefined;
    const { targets, unknown } = selectWaitTargets(table.state(), requested);
    if (unknown.length > 0) {
      throw new Error(
        `unknown run "${unknown.join('", "')}". Available: ${
          table
            .runs()
            .map((run) => run.runId)
            .join(", ") || "(none)"
        }`,
      );
    }

    const runIds = targets.map((run) => run.runId);
    if (runIds.length === 0) {
      return structuredResult("no subagent runs to wait for", {
        action: "wait",
        runs: [],
        timedOut: false,
        receipt: observeRuns([]),
      });
    }

    for (const runId of runIds) {
      const record = table.record(runId);
      if (!record) continue;
      record.awaited = true;
      if (onUpdate) record.liveUpdate = onUpdate;
    }
    let timedOut: boolean;
    try {
      timedOut = await waitUntilSettled(runIds, {
        timeoutMs: params.timeoutMs ?? DEFAULT_WAIT_MS,
        signal,
      });
    } finally {
      for (const runId of runIds) {
        const record = table.record(runId);
        if (!record) continue;
        record.liveUpdate = undefined;
        if (!isTerminal(record.run.status)) record.awaited = false;
      }
    }

    const result = collectWaitResult(
      table.state(),
      runIds,
      timedOut,
      Date.now(),
    );
    // settle 先于本次 wait 时正文可能已经注入主会话，wait 再带一份就是重复投递。
    for (const waited of result.runs) {
      if (waited.text !== "" && table.record(waited.runId)?.injected === true) {
        waited.text = `result already delivered as a subagent message in this session (run ${waited.runId}); not repeated here.`;
      }
    }
    return structuredResult(renderWaitResult(result), {
      action: "wait",
      runs: result.runs,
      timedOut,
      receipt: observeRuns(
        runIds.flatMap((runId) => {
          const run = table.run(runId);
          return run === undefined ? [] : [run];
        }),
      ),
    });
  };

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: [
      "Delegate work to a focused child agent with its own isolated context.",
      "Use it when a task would flood this conversation with intermediate reads, or when an independent review is worth more than your own second look.",
      "Actions: run (default) starts an agent; list shows active runs; status shows one run; stop cancels one and hands back what the child had already found (its last words, tool trail, files touched).",
      "To block until runs finish, call the separate subagent_wait tool; it is model-only on purpose, because a script's return value is not evidence that the model received the result. `/subagent doctor` prints the resolved profiles and config.",
      "Children cannot see this conversation, so put the whole task in `task`.",
      "Also give each run a short `title` naming what it is for (a few words); it is only for the progress UI, so the child never sees it as instructions — keep the full prompt in `task`.",
      "Background runs (default) return immediately and report back when finished.",
      `A foreground run (background:false) holds this session until the child settles or ${FOREGROUND_DETACH_MS / 60_000} minutes pass; after that it is moved to the background and its result arrives as a message. Use foreground only for a task that finishes in a couple of minutes.`,
      "If you intend to block on this run's result right away, omit `background` (foreground) instead of launching in the background and immediately calling subagent_wait — foreground detaches itself after the same timeout, with one step less.",
      "Give the child a budget in `task`: which files to read, what to produce, and how long the answer should be. An unbounded task is what turns a 5-minute delegation into a 45-minute one.",
    ].join(" "),
    promptGuidelines: [
      "Give every subagent run a short `title` (what this run is for, in a few words) so progress lists can tell parallel runs apart; the full instructions still go in `task`.",
      "To wait for background runs, call the subagent_wait tool. Never sleep or poll in bash to wait for a subagent; one wait call returns every requested result.",
      'A wait that times out means the child is slow, not that it finished. Report the elapsed time, do other work or end the turn, and wait again only when you have nothing else to do; use action "status" or "stop" on a run that shows `quiet`.',
    ],
    parameters: Type.Object({
      action: Type.Optional(
        StringEnum(SUBAGENT_ACTIONS, {
          description: "run (default) | list | status | stop",
        }),
      ),
      agent: Type.Optional(
        Type.String({ description: AGENT_PARAM_DESCRIPTION }),
      ),
      task: Type.Optional(
        Type.String({
          description: "Self-contained task for the child. Required for run.",
        }),
      ),
      title: Type.Optional(
        Type.String({
          description:
            "Short display title for progress UI, a few words naming what this run is for (e.g. 「判断维度取证」). Optional; derived from task when omitted.",
        }),
      ),
      background: Type.Optional(
        Type.Boolean({ description: "Run in the background. Default: true." }),
      ),
      runId: Type.Optional(
        Type.String({ description: "Run id, for status and stop." }),
      ),
    }),
    execute: async (
      _toolCallId,
      params,
      _signal,
      onUpdate,
      ctx,
    ): Promise<AgentToolResult<StructuredPayload>> => {
      lastContext = ctx;
      const action = parseAction(params.action);

      switch (action) {
        case "list": {
          const live = table
            .runs()
            .filter(
              (run) => !isTerminal(run.status) || run.status === "intermediate",
            );
          const text =
            live.length === 0
              ? "no active subagent runs"
              : live.map((run) => describeRun(run.runId)).join("\n");
          return structuredResult(text, {
            action,
            runs: live.map((run) => ({
              runId: run.runId,
              agent: run.agent,
              status: run.status,
              step: run.step,
            })),
            receipt: observeRuns(live),
          });
        }

        case "status": {
          const runId = params.runId?.trim();
          if (!runId) throw new Error("status requires runId");
          const run = table.run(runId);
          if (!run) throw new Error(`unknown run "${runId}"`);
          const text = [
            describeRun(runId),
            run.status === "intermediate"
              ? "\nintermediate answer (not a result):"
              : "",
            run.resultText ? `\nresult:\n${run.resultText}` : "",
            run.error ? `\nerror: ${run.error}` : "",
          ]
            .filter(Boolean)
            .join("\n");
          return structuredResult(text, {
            action,
            runId,
            agent: run.agent,
            status: run.status,
            resultText: run.resultText ?? null,
            error: run.error ?? null,
            receipt: observeRuns([run]),
          });
        }

        case "stop": {
          const runId = params.runId?.trim();
          if (!runId) throw new Error("stop requires runId");
          const findings = stopRun(runId, { notify: false });
          const run = table.run(runId);
          const head = `stopped ${runId} (${run?.status ?? "unknown"})`;
          return structuredResult(findings ? `${head}\n\n${findings}` : head, {
            action,
            runId,
            status: run?.status ?? null,
            findings,
            receipt: observeRuns(run === undefined ? [] : [run]),
          });
        }

        case "run": {
          const task = params.task?.trim();
          if (!task) throw new Error("run requires task");

          const background = params.background ?? true;
          let startedRunId: string | undefined;
          let outcome: RunOutcome;
          try {
            outcome = await runTask({
              agent: params.agent,
              task,
              title: params.title,
              background,
              onRunId: (runId) => {
                startedRunId = runId;
                if (onUpdate && !background) {
                  const record = table.record(runId);
                  if (record) record.liveUpdate = onUpdate;
                }
              },
            });
          } finally {
            if (startedRunId) {
              const record = table.record(startedRunId);
              if (record) record.liveUpdate = undefined;
            }
          }

          if (outcome.kind === "settled" && outcome.status === "failed") {
            throw new Error(outcome.text || `subagent ${outcome.runId} failed`);
          }

          if (outcome.kind === "detached") {
            const head =
              `subagent ${outcome.agent} (${outcome.runId}) still running after ` +
              `${formatElapsed(outcome.elapsedMs)} (last: ${outcome.step ?? "no tool yet"}).`;
            const activity =
              outcome.tail.length > 0
                ? `\n\nRecent activity:\n${outcome.tail.join("\n")}`
                : "";
            const advice =
              `\n\nMoved to the background; the result will arrive as a message. ` +
              `Do not re-run the same task — use action "status" or the subagent_wait tool on ${outcome.runId}.`;
            return structuredResult(`${head}${activity}${advice}`, {
              action,
              runId: outcome.runId,
              agent: outcome.agent,
              status: null,
              detached: true,
              elapsedMs: outcome.elapsedMs,
              step: outcome.step,
              tail: outcome.tail,
              resultText: "",
              receipt: observeRuns(
                [table.run(outcome.runId)].flatMap((run) =>
                  run === undefined ? [] : [run],
                ),
              ),
            });
          }

          const text =
            outcome.kind !== "settled"
              ? `subagent ${outcome.agent} (${outcome.runId}) started in the background`
              : outcome.status === "intermediate"
                ? `subagent ${outcome.agent} (${outcome.runId}) stopped with an intermediate answer, which is not a result.\n\n${outcome.text.trim()}`
                : outcome.text.trim() ||
                  `subagent ${outcome.agent} (${outcome.runId}) ${outcome.status}`;

          return structuredResult(text, {
            action,
            runId: outcome.runId,
            agent: outcome.agent,
            status: outcome.kind === "settled" ? outcome.status : null,
            resultText: outcome.kind === "settled" ? outcome.text : "",
            receipt: observeRuns(
              [table.run(outcome.runId)].flatMap((run) =>
                run === undefined ? [] : [run],
              ),
            ),
          });
        }

        default: {
          const unhandled: never = action;
          throw new Error(`unhandled action ${String(unhandled)}`);
        }
      }
    },
  });

  pi.registerTool({
    name: "subagent_wait",
    label: "Wait for subagents",
    description:
      "Block this turn until the given subagent runs settle (or the timeout passes), and return their results. " +
      "Omit runIds to wait for every active run. Background runs whose results already arrived are not affected. " +
      "Call it directly, not from a codemode script.",
    exposure: "model-only",
    parameters: Type.Object({
      runIds: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Run ids to wait for. Omit to wait for every active run.",
        }),
      ),
      timeoutMs: Type.Optional(
        Type.Number({
          description:
            "How long wait blocks before reporting partial progress. Default 300000.",
        }),
      ),
    }),
    execute: async (
      _toolCallId,
      params,
      signal,
      onUpdate,
      ctx,
    ): Promise<AgentToolResult<StructuredPayload>> => {
      lastContext = ctx;
      return await waitForRuns(params, signal, onUpdate);
    },
  });

  pi.on("session_start", (_event, ctx) => {
    reportUnsettledRuns(ctx);
    table.reset(stateFromLedger(ctx).runs);
    stopTicker();
    // 放在重建 state 之后：等待方醒来读到 ledger 重建出的终态，与重置前一致。
    notifySettled();
  });

  pi.on("session_shutdown", () => {
    stopTicker();
    for (const record of table.records()) record.liveUpdate = undefined;
    // 会话没了，run 就是停了；先落成 stopped 再唤醒，等待方拿到的结论和以前一致。
    for (const run of activeRuns(table.state())) {
      recordRun(run.runId, "stopped");
      mutate((current) => stop(current, run.runId, maxConcurrent, Date.now()));
    }
    for (const record of table.records())
      table.clearResources(record.run.runId);
    notifySettled();
    // 之后的 ctx 已经 stale，读它的任何字段都会抛；widget 刷新直接跳过。
    lastContext = undefined;
  });

  try {
    pi.events.on(RPC_REQUEST_CHANNEL, onRpcRequest);
    pi.events.on(PLAN_MODE_STATUS_OWNER_CHANNEL, onStatusOwner);
    pi.events.on(snapshotRequestChannel(SUBAGENT_STATE_CHANNEL), (raw) => {
      if (!isSnapshotRequest(raw)) return;
      publishSnapshot(true);
    });
  } catch (error) {
    log.warn("rpc subscription failed", {
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  const runtime: SubagentRuntime = {
    readState: () => table.state(),
    refreshWidget,
    loadProfiles: async (cwd?: string) =>
      loadProfiles(cwd ?? lastContext?.cwd ?? process.cwd()),
    run: runTask,
    steer,
    stopRun,
    doctor: () => doctor(lastContext),
    waitFor,
  };

  pi.registerCommand("subagent", {
    description:
      "Print resolved agent profiles and config (usage: /subagent doctor)",
    handler: async (args: string, ctx) => {
      const subcommand = args.trim().toLowerCase();
      if (subcommand !== "" && subcommand !== "doctor") {
        ctx.ui.notify("usage: /subagent doctor", "warning");
        return;
      }
      const lines = await doctor(ctx);
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  registerAgentsCommand(pi, runtime);

  return runtime;
}

export default function extension(pi: ExtensionAPI): void {
  registerSubagent(pi);
}
