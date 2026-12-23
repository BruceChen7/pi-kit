/**
 * subagent 运行状态机（Functional Core）。
 *
 * 所有函数都是 value in / value out：接 `SubagentState`，返回新的 `SubagentState`。
 * 没有 session、没有 timer、没有 IO —— 时间由调用方作为 `now` 传入。
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import type { AgentProfile } from "./agents.ts";

export type RunStatus =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "stopped"
  | "intermediate";

export type TerminalStatus = "done" | "failed" | "stopped" | "intermediate";

export type TranscriptRole = "user" | "assistant" | "tool";

export type TranscriptToolStatus = "running" | "done" | "error";

export type TranscriptLine = {
  role: TranscriptRole;
  text: string;
  at: number;
  toolCallId?: string;
  toolName?: string;
  target?: string;
  status?: TranscriptToolStatus;
  output?: string;
};

export type PermissionScope = "read-only" | "read-write";

export type RunCapabilities = {
  writeFiles: boolean;
  execCommands: boolean;
  network: boolean;
};

export type RunPermissions = {
  scope: PermissionScope;
  tools: string[];
  capabilities: RunCapabilities;
};

export type RunMeta = {
  tools?: string[];
  scope?: PermissionScope;
  capabilities?: RunCapabilities;
  parentTools?: string[];
  parentMcp?: boolean;
  parentScope?: PermissionScope;
  parentCapabilities?: RunCapabilities;
  model?: string;
  thinking?: string;
  parentRunId?: string;
  retryOf?: string;
  depth?: number;
};

export type SubagentRun = RunMeta & {
  runId: string;
  agent: string;
  task: string;
  /** 派发方显式给的短标题（admit 时已归一化）；缺省时显示层从 task 派生（displayTitle）。 */
  title?: string;
  status: RunStatus;
  startedAt: number;
  endedAt?: number;
  /** 最近一次工具名，给 widget 用。 */
  step: string | null;
  /** 最近一次子会话事件的时间；`progressLine` 用它区分「在跑」和「静默」。 */
  lastEventAt: number;
  transcript: TranscriptLine[];
  resultText?: string;
  error?: string;
  background: boolean;
};

export type SubagentState = {
  runs: SubagentRun[];
};

/** widget 只用这三个 tone：accent 强调、muted 弱化、dim 最弱。 */
export type Tone = "accent" | "muted" | "dim";
export type Colorize = (tone: Tone, text: string) => string;

export type WidgetOptions = {
  /** 宿主能自动展开的行数上限（不含 header）。不传 = 全列。 */
  maxRows?: number;
  /** 宿主不认颜色时别传，输出保持纯文本。 */
  colorize?: Colorize;
};

export type AdmitRequest = RunMeta & {
  runId: string;
  agent: string;
  task: string;
  /** 可选显式短标题；归一化只在 admit 做一次，存进 SubagentRun.title。 */
  title?: string;
  background: boolean;
};

export type SettleInput = {
  runId: string;
  status: "done" | "failed" | "intermediate";
  resultText?: string;
  error?: string;
};

export type DoctorInput = {
  scannedDirs: string[];
  profiles: readonly AgentProfile[];
  maxConcurrent: number;
  hostKind: string;
  customPanels: boolean;
  parentModel: string;
  parentThinking: string;
  cwd: string;
  /** 当前生效的日志级别与它的来源文件，用来解释"为什么没有日志"。 */
  logLevel?: string;
  logConfigPath?: string;
};

/** `wait` 要等谁：目标 run 与调用方给错的 id 分开返回，让 Shell 决定抛不抛。 */
export type WaitTargets = {
  targets: SubagentRun[];
  unknown: string[];
};

export type WaitedRun = {
  runId: string;
  agent: string;
  status: RunStatus;
  text: string;
  /** 非终态 run 的实时进度（elapsed / step / quiet）；终态为 undefined。 */
  progress?: string;
};

export type WaitResult = {
  runs: WaitedRun[];
  timedOut: boolean;
};

export const DEFAULT_MAX_CONCURRENT = 4;
export const MAX_RESULT_CHARS = 8000;
export const MAX_TRANSCRIPT_LINES = 40;
/**
 * 前台 `run` 最多占用主会话这么久，到点转后台。
 *
 * 实测（2026-11-02）：一次只读调查的前台 run 跑了 23.5 分钟，另一次 45.6 分钟，
 * 期间用户以为 agent 卡死。转后台保住子会话的成果，同时把控制权交回主会话。
 */
export const FOREGROUND_DETACH_MS = 10 * 60_000;

const TERMINAL: readonly RunStatus[] = [
  "done",
  "failed",
  "stopped",
  "intermediate",
];

export const isTerminal = (status: RunStatus): status is TerminalStatus =>
  TERMINAL.includes(status);

export const createState = (): SubagentState => ({ runs: [] });

export const findRun = (
  state: SubagentState,
  runId: string,
): SubagentRun | undefined => state.runs.find((run) => run.runId === runId);

export const activeRuns = (state: SubagentState): SubagentRun[] =>
  state.runs.filter((run) => !isTerminal(run.status));

/**
 * 显式 runIds 按给定顺序去重；不给就取所有非终态 run。
 * 未知 id 单独返回 —— 纯函数不抛，抛不抛是 Shell 的调用方契约。
 */
export function selectWaitTargets(
  state: SubagentState,
  runIds?: readonly string[],
): WaitTargets {
  if (runIds === undefined) return { targets: activeRuns(state), unknown: [] };

  const targets: SubagentRun[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const raw of runIds) {
    const runId = raw.trim();
    if (!runId || seen.has(runId)) continue;
    seen.add(runId);
    const run = findRun(state, runId);
    if (run) targets.push(run);
    else unknown.push(runId);
  }
  return { targets, unknown };
}

/**
 * 按 id 从当前 state 读结论。超时时非终态条目的 status 原样保留，text 为空。
 * 会话重置会让 run 消失，这类 id 读成 stopped，与等待方拿到的结论一致。
 */
export function collectWaitResult(
  state: SubagentState,
  runIds: readonly string[],
  timedOut: boolean,
  now: number = Date.now(),
): WaitResult {
  const runs = runIds.map((runId): WaitedRun => {
    const run = findRun(state, runId);
    if (!run) return { runId, agent: "unknown", status: "stopped", text: "" };
    return {
      runId: run.runId,
      agent: run.agent,
      status: run.status,
      text:
        run.status === "intermediate"
          ? ""
          : (run.resultText ?? run.error ?? ""),
      progress: progressLine(run, now),
    };
  });
  return { runs, timedOut };
}

export type Delivery =
  | { deliver: true; body: string }
  | { deliver: false; reason: string };

export const deliveryFor = (run: SubagentRun): Delivery => {
  if (run.status === "intermediate") {
    return {
      deliver: false,
      reason: "intermediate answer; its work did not settle",
    };
  }
  return { deliver: true, body: run.resultText ?? run.error ?? "(no output)" };
};

/** 超时必须写清楚没等完，否则调用方会把部分结果读成全部完成。 */
export function renderWaitResult(result: WaitResult): string {
  if (result.runs.length === 0) return "no subagent runs to wait for";

  const lines = result.runs.map((run) => {
    // 非终态行直接用进度行（agent · runId · running 12m · step · quiet 38s）：
    // 超时结果只有 status 一个词时，调用方看不出「在跑」还是「卡住」。
    const head = run.progress ?? `${run.runId} ${run.agent} ${run.status}`;
    return run.text ? `${head}\n${run.text}` : head;
  });
  const intermediate = result.runs.filter(
    (run) => run.status === "intermediate",
  );
  const intermediateNote =
    intermediate.length === 0
      ? []
      : [
          "",
          `${intermediate.length} run(s) stopped with an intermediate answer; ` +
            "that text is not a result. Re-run or steer the agent if you need one: " +
            intermediate.map((run) => run.runId).join(", "),
        ];

  if (!result.timedOut) {
    return [...lines, ...intermediateNote].join("\n\n");
  }

  const settled = result.runs.filter((run) => isTerminal(run.status)).length;
  const running = result.runs.length - settled;
  return [
    `timed out with ${settled}/${result.runs.length} settled; ${running} still running`,
    "",
    ...lines,
    ...intermediateNote,
    "",
    "Still-running agents keep going in the background. Do other work or end the turn; " +
      "wait again only when you have nothing else to do, and use `status`/`stop` on a run that shows `quiet`.",
  ].join("\n");
}

const countRunning = (state: SubagentState): number =>
  state.runs.filter((run) => run.status === "running").length;

/** 按插入顺序把 queued 提升为 running，直到占满并发。 */
function promote(state: SubagentState, maxConcurrent: number): SubagentState {
  let capacity = maxConcurrent - countRunning(state);
  if (capacity <= 0) return state;

  const runs = state.runs.map((run): SubagentRun => {
    if (capacity > 0 && run.status === "queued") {
      capacity -= 1;
      return { ...run, status: "running" };
    }
    return run;
  });

  return { runs };
}

export function admit(
  state: SubagentState,
  request: AdmitRequest,
  maxConcurrent: number = DEFAULT_MAX_CONCURRENT,
  now: number = Date.now(),
): { state: SubagentState; outcome: "running" | "queued" } {
  const title = normalizeTitle(request.title);
  const run: SubagentRun = {
    runId: request.runId,
    agent: request.agent,
    task: request.task,
    ...(title === undefined ? {} : { title }),
    status: "queued",
    startedAt: now,
    step: null,
    lastEventAt: now,
    transcript: [],
    background: request.background,
    ...(request.tools === undefined ? {} : { tools: [...request.tools] }),
    ...(request.scope === undefined ? {} : { scope: request.scope }),
    ...(request.capabilities === undefined
      ? {}
      : { capabilities: { ...request.capabilities } }),
    ...(request.parentTools === undefined
      ? {}
      : { parentTools: [...request.parentTools] }),
    ...(request.parentMcp === undefined
      ? {}
      : { parentMcp: request.parentMcp }),
    ...(request.parentScope === undefined
      ? {}
      : { parentScope: request.parentScope }),
    ...(request.parentCapabilities === undefined
      ? {}
      : { parentCapabilities: { ...request.parentCapabilities } }),
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.thinking === undefined ? {} : { thinking: request.thinking }),
    ...(request.parentRunId === undefined
      ? {}
      : { parentRunId: request.parentRunId }),
    ...(request.retryOf === undefined ? {} : { retryOf: request.retryOf }),
    ...(request.depth === undefined ? {} : { depth: request.depth }),
  };

  const next = promote({ runs: [...state.runs, run] }, maxConcurrent);
  const admitted = findRun(next, request.runId);

  return {
    state: next,
    outcome: admitted?.status === "running" ? "running" : "queued",
  };
}

export function start(
  state: SubagentState,
  runId: string,
  now: number = Date.now(),
): SubagentState {
  return {
    runs: state.runs.map((run) =>
      run.runId === runId && run.status === "queued"
        ? { ...run, status: "running", startedAt: now }
        : run,
    ),
  };
}

export function setStep(
  state: SubagentState,
  runId: string,
  step: string | null,
  now: number = Date.now(),
): SubagentState {
  return {
    runs: state.runs.map((run) =>
      run.runId === runId ? { ...run, step, lastEventAt: now } : run,
    ),
  };
}

/**
 * 前台 run 到点转后台：主会话不再等它，settle 时走已有的后台投递路径。
 *
 * 终态 run 原样返回。调用方在超时后要先复查终态——先 settle 的 run
 * 结果已经在返回值里，不能再标成后台，否则那条结果会丢。
 */
export function detachToBackground(
  state: SubagentState,
  runId: string,
): SubagentState {
  return {
    runs: state.runs.map((run) =>
      run.runId === runId && !isTerminal(run.status)
        ? { ...run, background: true }
        : run,
    ),
  };
}

/** detached 结果里的现场：最近 N 行 transcript，每行截到一个屏幕宽。 */
export function recentTranscriptLines(
  run: SubagentRun,
  count = 3,
  width = 120,
): string[] {
  return run.transcript.slice(-count).map((line) => {
    const prefix = `[${line.role}] `;
    const budget = Math.max(0, width - prefix.length);
    const text =
      line.text.length > budget
        ? `${line.text.slice(0, Math.max(0, budget - 1))}…`
        : line.text;
    return `${prefix}${text}`;
  });
}

export function appendTranscript(
  state: SubagentState,
  runId: string,
  line: TranscriptLine,
): SubagentState {
  return {
    runs: state.runs.map((run) => {
      if (run.runId !== runId) return run;
      const transcript = [...run.transcript];
      if (
        line.role === "tool" &&
        line.toolName !== undefined &&
        line.status === "running" &&
        line.output !== undefined
      ) {
        for (let index = transcript.length - 1; index >= 0; index -= 1) {
          const previous = transcript[index];
          if (
            previous === undefined ||
            previous.role !== "tool" ||
            previous.status !== "running" ||
            previous.toolName !== line.toolName ||
            (line.toolCallId !== undefined &&
              previous.toolCallId !== line.toolCallId)
          ) {
            continue;
          }
          transcript[index] = { ...previous, output: line.output, at: line.at };
          return { ...run, transcript, lastEventAt: line.at };
        }
      }
      if (
        line.role === "tool" &&
        line.toolName !== undefined &&
        (line.status === "done" || line.status === "error")
      ) {
        for (let index = transcript.length - 1; index >= 0; index -= 1) {
          const previous = transcript[index];
          if (
            previous === undefined ||
            previous.role !== "tool" ||
            previous.status !== "running" ||
            previous.toolName !== line.toolName ||
            (line.toolCallId !== undefined &&
              previous.toolCallId !== line.toolCallId)
          ) {
            continue;
          }
          transcript[index] = {
            ...previous,
            status: line.status,
            ...(line.output === undefined ? {} : { output: line.output }),
            at: line.at,
          };
          return { ...run, transcript, lastEventAt: line.at };
        }
      }
      transcript.push(line);
      return {
        ...run,
        transcript: transcript.slice(-MAX_TRANSCRIPT_LINES),
        lastEventAt: line.at,
      };
    }),
  };
}

/**
 * 收敛到一个终态。对同一 runId 重复调用是幂等的：
 * 已经终态的 run 不会被覆盖，`endedAt` 也不会被改写。
 */
export function settle(
  state: SubagentState,
  input: SettleInput,
  maxConcurrent: number = DEFAULT_MAX_CONCURRENT,
  now: number = Date.now(),
): SubagentState {
  const target = findRun(state, input.runId);
  if (!target || isTerminal(target.status)) return state;

  const settled: SubagentState = {
    runs: state.runs.map((run) => {
      if (run.runId !== input.runId) return run;
      return {
        ...run,
        status: input.status,
        endedAt: now,
        step: null,
        resultText:
          input.resultText === undefined
            ? run.resultText
            : clipResult(input.resultText),
        error: input.error,
      };
    }),
  };

  return promote(settled, maxConcurrent);
}

/**
 * 停掉一个 run，并把打捞到的现场（`findings`）留在 `resultText` 上。
 *
 * 停掉的 run 以前只有 `(no output)`，主会话拿不到子会话 29 分钟里看到的任何东西。
 * findings 由 Shell 在 abort 之前从子会话里打捞（`salvageFindings`），这里只负责
 * 落地：终态的 run 不会被覆盖，重复调用幂等。
 */
export function stop(
  state: SubagentState,
  runId: string,
  maxConcurrent: number = DEFAULT_MAX_CONCURRENT,
  now: number = Date.now(),
  findings = "",
): SubagentState {
  const target = findRun(state, runId);
  if (!target || isTerminal(target.status)) return state;

  const stopped: SubagentState = {
    runs: state.runs.map((run) =>
      run.runId === runId
        ? {
            ...run,
            status: "stopped",
            endedAt: now,
            step: null,
            resultText: findings ? clipResult(findings) : run.resultText,
          }
        : run,
    ),
  };

  return promote(stopped, maxConcurrent);
}

export function clipResult(
  text: string,
  limit: number = MAX_RESULT_CHARS,
): string {
  if (text.length <= limit) return text;
  const dropped = text.length - limit;
  return `${text.slice(0, limit)}\n\n[truncated ${dropped} chars]`;
}

export const formatElapsed = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
};

const STATUS_GLYPH: Record<RunStatus, string> = {
  queued: "·",
  running: "▸",
  done: "✓",
  failed: "✗",
  stopped: "■",
  intermediate: "…",
};

/** 静默多久之后开始在进度行里标注 `quiet`。 */
export const QUIET_AFTER_MS = 30_000;

/** 距上一次子会话事件过了多久。静默判定只在这里算一次。 */
const quietMsFor = (run: SubagentRun, now: number): number =>
  Math.max(0, now - run.lastEventAt);

/**
 * 一行运行期进度：`explore a1b2c3d4 · running 4m10s · grep subagent · quiet 38s`。
 * 终态返回 undefined，调用方据此撤掉进度展示。
 */
export function progressLine(
  run: SubagentRun,
  now: number = Date.now(),
): string | undefined {
  if (isTerminal(run.status)) return undefined;

  const elapsed = formatElapsed((run.endedAt ?? now) - run.startedAt);
  const head = `${run.agent} ${run.runId} · ${run.status} ${elapsed}`;
  if (run.status === "queued") return `${head} · waiting for slot`;

  const step = run.step ? ` · ${run.step}` : " · no tool yet";
  const quietMs = quietMsFor(run, now);
  const quiet =
    quietMs >= QUIET_AFTER_MS ? ` · quiet ${formatElapsed(quietMs)}` : "";
  return `${head}${step}${quiet}`;
}

/** footer 状态行：单个 run 用它的进度行，多个 run 只报数量。 */
export function statusLine(
  state: SubagentState,
  now: number = Date.now(),
): string | undefined {
  const live = activeRuns(state);
  if (live.length === 0) return undefined;

  if (live.length === 1) {
    const run = live[0];
    const elapsed = formatElapsed((run.endedAt ?? now) - run.startedAt);
    return `subagent ${run.agent} ${elapsed}`;
  }

  const running = live.filter((run) => run.status === "running").length;
  return `subagent ${running} running, ${live.length - running} queued`;
}

/**
 * widget 单行预算（显示列）。字符串数组拿不到终端宽度，按 80 列终端减两侧
 * 内边距再留 2 列余量算；超了 TUI 会换行，把 widget 顶高。
 */
export const WIDGET_LINE_BUDGET = 76;

const WIDGET_GAP = 2;

/** 右列最多占的列数。MCP 工具名可能很长，不设上限会把整行顶出预算。 */
const WIDGET_RIGHT_MAX = 40;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * 按显示列截断。不用 pi-tui 的 truncateToWidth：那个连纯文本也会插 ANSI reset，
 * 无色宿主会看到转义码。按 grapheme 累加，否则 `⚠️` 这种序列会被当成 1 列。
 */
export function truncateToColumns(
  text: string,
  maxCols: number,
  ellipsis = "…",
): string {
  if (maxCols <= 0) return "";
  if (visibleWidth(text) <= maxCols) return text;

  const ellipsisWidth = visibleWidth(ellipsis);
  if (ellipsisWidth >= maxCols)
    return ellipsisWidth === maxCols ? ellipsis : "";

  const budget = maxCols - ellipsisWidth;
  let kept = "";
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const width = visibleWidth(segment);
    if (used + width > budget) break;
    kept += segment;
    used += width;
  }
  return `${kept}${ellipsis}`;
}

/**
 * 中间截断并保留尾部：区分信息常在尾部（文件名、runId 后段），
 * 头截只剩共有前缀（`/Users/…/agent/sessions/…`）。头占约四成、尾占六成。
 */
export function truncateMiddleToColumns(
  text: string,
  maxCols: number,
  ellipsis = "…",
): string {
  if (maxCols <= 0) return "";
  if (visibleWidth(text) <= maxCols) return text;

  const ellipsisWidth = visibleWidth(ellipsis);
  if (ellipsisWidth >= maxCols)
    return ellipsisWidth === maxCols ? ellipsis : "";

  const budget = maxCols - ellipsisWidth;
  const segments = [...graphemes.segment(text)].map((part) => part.segment);
  const headBudget = Math.floor(budget * 0.4);
  let head = "";
  let headUsed = 0;
  for (const segment of segments) {
    const width = visibleWidth(segment);
    if (headUsed + width > headBudget) break;
    head += segment;
    headUsed += width;
  }
  let tail = "";
  let tailUsed = 0;
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i] ?? "";
    const width = visibleWidth(segment);
    if (tailUsed + width > budget - headUsed) break;
    tail = segment + tail;
    tailUsed += width;
  }
  return `${head}${ellipsis}${tail}`;
}

/**
 * 派发 prompt 的样板行：父级模板常把 Repo:/cwd/预算说明写在最前，
 * 五块并行派发时这几行全同 — 拿它当任务摘要，五条进度行长得一模一样。
 */
const TASK_BOILERPLATE: readonly RegExp[] = [
  /^repo\s*[:：]/i,
  /^cwd\s*[:：]/i,
  /^working directory\s*[:：]/i,
  /^budget\s*[:：]/i,
  /^预算\s*[:：]/,
];

/** 一条 ≤ 预算条款；样板行要 ≥2 条才算，单条可能是任务标题本身（如「读 ≤8 个文件并写结论」）。 */
const LE_BUDGET_CLAUSE = /≤\s*\d+\s*(个文件|行|分钟|字)/g;

const isTaskBoilerplate = (line: string): boolean =>
  TASK_BOILERPLATE.some((pattern) => pattern.test(line)) ||
  (/^(读|输出|预算)/.test(line) &&
    (line.match(LE_BUDGET_CLAUSE)?.length ?? 0) >= 2);

/**
 * 任务摘要：第一条非空、非样板行，压掉行内多余空白，剥掉行首 `Task:`/`任务:` 标签。
 * 全是样板行时回落第一条非空行 — 摘要宁可原样，不编标题。
 */
export function summarizeTask(task: string): string {
  const lines = task
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const line = lines.find((part) => !isTaskBoilerplate(part)) ?? lines[0] ?? "";
  return line.replace(/^(task|任务)\s*[:：]\s*/i, "").replace(/\s+/g, " ");
}

/** 标题存储上限（显示列）；与 step 标签同档，保证任何消费者拿到的标题都放得下。 */
export const TITLE_MAX_COLS = 48;

// biome-ignore lint/suspicious/noControlCharactersInRegex: 终端转义序列本来就以 ESC 开头
const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;
const TITLE_LEADING_ORPHANS = /^[）)］\]｝}」』】。，、：；:;·—–\-/|]+/;
const TITLE_TRAILING_ORPHANS = /[，。、：；:;·—–\-/|]+$/;

/**
 * 标题归一化（唯一入口，admit 调用）：去 ANSI、折叠空白、剥首尾孤儿标点、
 * 超长按列截断。空结果归一成 undefined —— 不存空标题，下游免检。
 * 幂等：对已归一化的标题再跑一遍结果不变。
 */
export function normalizeTitle(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw
    .replace(ANSI_PATTERN, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(TITLE_LEADING_ORPHANS, "")
    .replace(TITLE_TRAILING_ORPHANS, "")
    .trim();
  if (cleaned === "") return undefined;
  return truncateToColumns(cleaned, TITLE_MAX_COLS);
}

const TITLE_LABEL_LINE = /^(?:title|标题|task|任务)\s*[:：]\s*(.+)$/i;
const TITLE_HEADING_LINE = /^#{1,6}\s+(.+)$/;

/**
 * 从 task 里派生标题（无显式 title 时的兜底）：显式标签行 / Markdown 标题行
 * 优先，其次 summarizeTask 的首行口径。派生结果同样过 normalizeTitle，
 * 保证显示层拿到的永远是可独立成文的短文本。
 */
function derivedTitle(task: string): string {
  const lines = task
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .slice(0, 8);
  for (const line of lines) {
    const label = TITLE_LABEL_LINE.exec(line)?.[1];
    const heading = TITLE_HEADING_LINE.exec(line)?.[1];
    const candidate = normalizeTitle(label ?? heading);
    if (candidate !== undefined) return candidate;
  }
  return normalizeTitle(summarizeTask(task)) ?? "";
}

/**
 * 显示标题的唯一真源：显式 title（已归一化，防御性再归一以覆盖手工构造的 run）
 * 优先，其次从 task 派生。widget / fleet / ledger 都走这里，不各自猜。
 */
export function displayTitle(run: Pick<SubagentRun, "task" | "title">): string {
  return normalizeTitle(run.title) ?? derivedTitle(run.task);
}

const hasExplicitTitle = (run: SubagentRun): boolean =>
  normalizeTitle(run.title) !== undefined;

/**
 * 右列：排队只报排队；静默时报静默时长，并把上一步(带目标)留在后面 —
 * 光说 quiet 不说它停在哪一步，读者没法判断是真卡住还是在等一个长命令。
 */
function widgetRight(run: SubagentRun, now: number): string {
  const elapsed = formatElapsed((run.endedAt ?? now) - run.startedAt);
  const quietMs = quietMsFor(run, now);
  const head =
    run.status === "queued"
      ? `queued ${elapsed}`
      : quietMs >= QUIET_AFTER_MS
        ? `${elapsed}  quiet ${formatElapsed(quietMs)}`
        : elapsed;
  if (run.status === "queued") return truncateToColumns(head, WIDGET_RIGHT_MAX);

  // 先给 step 分配剩下的列再截：elapsed/quiet 前缀不参与截断；
  // 路径型 step 中截保尾（basename），其余头截保语义起点。
  const step = run.step ?? "no tool yet";
  const stepBudget = Math.max(
    0,
    WIDGET_RIGHT_MAX - visibleWidth(head) - WIDGET_GAP,
  );
  const fitted = step.includes("/")
    ? truncateMiddleToColumns(step, stepBudget)
    : truncateToColumns(step, stepBudget);
  return fitted === "" ? head : `${head}${" ".repeat(WIDGET_GAP)}${fitted}`;
}

/**
 * 一批任务摘要的共同领起（列表级）：扇出模板常给每条任务套同一句开头
 * （如「只读调查 (分区) …」），共同前缀不携带区分信息，却先吃掉截断预算 —
 * 右列 step 长时任务只剩十几列，四行全截成同一个前缀、区分段整段掉在截断点外。
 * 单条、任务全同、或剥完剩余不足 2 字时不剥：那时前缀本身就是内容。
 */
const TASK_PREFIX_SEP = /[\s（(—\-:：、/·|]/;

/**
 * 剥剩部分能否独立成题：首分句内闭括号不许超过开括号（否则是「判断），在…」式残句）、
 * 可见宽 ≥6、首分句互不相同（剥了仍分不出就白剥）。任一不过整批不剥 ——
 * 宁可显示共同句首，也不能显示谁都认不出的中段残片。
 */
function canStandaloneStripped(stripped: readonly string[]): boolean {
  const firstSentences: string[] = [];
  for (const rest of stripped) {
    if (rest === "") continue;
    if (visibleWidth(rest) < 6) return false;
    const first = rest.split(/[，。；;]/)[0] ?? rest;
    if (first.trim().length < 2) return false;
    const opens = first.split(/[（(]/).length - 1;
    const closes = first.split(/[）)]/).length - 1;
    if (closes > opens) return false;
    firstSentences.push(first);
  }
  return new Set(firstSentences).size === firstSentences.length;
}

function stripSharedTaskPrefix(tasks: readonly string[]): string[] {
  const nonEmpty = tasks.filter((task) => task !== "");
  if (nonEmpty.length < 2) return [...tasks];

  let prefix = nonEmpty[0] ?? "";
  for (const task of nonEmpty.slice(1)) {
    let i = 0;
    const max = Math.min(prefix.length, task.length);
    while (i < max && prefix[i] === task[i]) i++;
    prefix = prefix.slice(0, i);
    if (prefix === "") break;
  }
  while (
    prefix !== "" &&
    TASK_PREFIX_SEP.test(prefix[prefix.length - 1] ?? "")
  ) {
    prefix = prefix.slice(0, -1);
  }
  if (visibleWidth(prefix) < 4) return [...tasks];

  const stripped = tasks.map((task) => {
    if (task === "") return task;
    let rest = task.slice(prefix.length);
    while (rest !== "" && TASK_PREFIX_SEP.test(rest[0] ?? ""))
      rest = rest.slice(1);
    // 领起里的左括号被剥走后，尾部的右括号成孤儿（「(server/agentd — 注释清理)」）：
    // 只削多余的右括号——后缀里自有配对括号（如「做 x (y)」）不算多余。
    const opens = rest.split(/[（(]/).length - 1;
    let closes = rest.split(/[）)]/).length - 1;
    while (closes > opens && /[）)]$/.test(rest)) {
      rest = rest.slice(0, -1);
      closes--;
    }
    return rest;
  });
  if (!stripped.every((task, i) => tasks[i] === "" || task.length >= 2))
    return [...tasks];
  if (!canStandaloneStripped(stripped)) return [...tasks];
  return stripped;
}

/** 左列：`  ▸ explore a1b2c3d4  找 widget 渲染路径`。agent 名太长时先截名字，颜色照旧。task 是摘要（已剥共同领起）。 */
function widgetLeft(
  run: SubagentRun,
  task: string,
  maxCols: number,
  colorize?: Colorize,
): string {
  const glyph = STATUS_GLYPH[run.status];
  // 缩进 + glyph + 两个空格 + runId + 段间空格，剩下的才是 agent 名的额度。
  const fixed = 2 + 1 + 1 + 1 + run.runId.length + WIDGET_GAP;
  const agent = truncateToColumns(run.agent, Math.max(1, maxCols - fixed));
  const head = colorize
    ? `  ${colorize(run.status === "queued" ? "muted" : "accent", glyph)} ${colorize("accent", agent)} ${run.runId}`
    : `  ${glyph} ${agent} ${run.runId}`;

  const budget = maxCols - visibleWidth(head) - WIDGET_GAP;
  if (!task || budget <= 0) return head;
  return `${head}  ${truncateToColumns(task, budget)}`;
}

/**
 * widget 行。没有任何活跃 run 时返回空数组，让宿主把 widget 撤掉。
 *
 * `maxRows` 是宿主能自动展开的行数上限（不含 header）：折叠 chip 的宿主只在 widget
 * 由空变非空那一刻展开区间行数的 widget，超过就只剩一个 chip。不传
 * （TUI）就全列。右列贴到 `WIDGET_LINE_BUDGET`，所以多行时左列长短不影响对齐。
 */
export function renderWidgetLines(
  state: SubagentState,
  now: number = Date.now(),
  options: WidgetOptions = {},
): string[] {
  const live = activeRuns(state);
  if (live.length === 0) return [];

  const running = live.filter((run) => run.status === "running").length;
  const shown =
    options.maxRows === undefined
      ? live
      : live.slice(0, Math.max(0, options.maxRows));
  const hidden = live.length - shown.length;
  const more = hidden > 0 ? ` · +${hidden} more` : "";
  const header = `Subagents · ${running} running, ${live.length - running} queued${more}`;
  if (shown.length === 0) return [header];

  const rights = shown.map((run) => widgetRight(run, now));

  // 标题走 displayTitle 真源；共同前缀剥离只作用于派生标题组，
  // 显式标题原样显示、绝不改写（派发方给的标题不是用来猜的）。
  const titles = shown.map((run) => displayTitle(run));
  const derivedIndexes = shown.flatMap((run, index) =>
    hasExplicitTitle(run) ? [] : [index],
  );
  const strippedDerived = stripSharedTaskPrefix(
    derivedIndexes.map((index) => titles[index] ?? ""),
  );
  const derivedPosition = new Map(
    derivedIndexes.map((index, position) => [index, position]),
  );
  const displayTasks = titles.map((title, index) => {
    const position = derivedPosition.get(index);
    return position === undefined
      ? title
      : (strippedDerived[position] ?? title);
  });

  const rows = shown.map((run, index) => {
    // 逐行预算：本行右列多长，本行标题就剩多少。一行长 step 不再饿死其他行，
    // 行总宽仍由下面的 gap 补齐到预算，对齐不变。
    const leftCap =
      WIDGET_LINE_BUDGET - visibleWidth(rights[index] ?? "") - WIDGET_GAP;
    const left = widgetLeft(
      run,
      displayTasks[index] ?? "",
      leftCap,
      options.colorize,
    );
    const right = options.colorize
      ? options.colorize("dim", rights[index])
      : rights[index];
    const gap = " ".repeat(
      Math.max(
        WIDGET_GAP,
        WIDGET_LINE_BUDGET - visibleWidth(left) - visibleWidth(right),
      ),
    );
    return `${left}${gap}${right}`;
  });

  return [header, ...rows];
}

/** doctor：把解析后的真实配置摊平。配置类问题先看这个。 */
export function renderDoctor(input: DoctorInput): string[] {
  const lines: string[] = [];

  lines.push(`cwd: ${input.cwd}`);
  lines.push(`host: ${input.hostKind} (customPanels: ${input.customPanels})`);
  lines.push(`parent model: ${input.parentModel || "(unset)"}`);
  lines.push(`parent thinking: ${input.parentThinking || "(unset)"}`);
  lines.push(`max concurrent: ${input.maxConcurrent}`);
  if (input.logLevel) {
    lines.push(
      `log level: ${input.logLevel}${input.logConfigPath ? ` (${input.logConfigPath})` : ""}`,
    );
  }
  lines.push("");
  lines.push(`scanned dirs (${input.scannedDirs.length}):`);
  if (input.scannedDirs.length === 0) lines.push("  (none)");
  for (const dir of input.scannedDirs) lines.push(`  ${dir}`);

  lines.push("");
  lines.push(`profiles (${input.profiles.length}):`);
  for (const profile of input.profiles) {
    const model = profile.model ?? "(inherit)";
    const thinking = profile.thinking ?? "(inherit)";
    const codemode =
      profile.codemode === undefined ? "inherit" : String(profile.codemode);
    lines.push(
      `  ${profile.name} [${profile.source}] tools=${profile.tools.join(",")} model=${model} thinking=${thinking} prompt=${profile.promptMode} codemode=${codemode} mcp=${profile.mcp}`,
    );
  }

  return lines;
}

/** 给 FleetView 的会话视图用的纯渲染。 */
export function renderTranscript(run: SubagentRun, width = 100): string[] {
  const header = `${run.agent} ${run.runId} · ${run.status}${run.step ? ` · ${run.step}` : ""}`;
  const lines = [header, ""];

  for (const line of run.transcript) {
    const prefix = `[${line.role}] `;
    const text =
      line.text.length > width - prefix.length
        ? `${line.text.slice(0, width - prefix.length - 1)}…`
        : line.text;
    lines.push(`${prefix}${text}`);
  }

  if (run.transcript.length === 0) lines.push("(no activity yet)");
  if (run.resultText) {
    lines.push("", "result:", run.resultText);
  }
  if (run.error) {
    lines.push("", `error: ${run.error}`);
  }

  return lines;
}

export type LooseAgentEvent = {
  type: string;
  toolCallId?: string;
  toolName?: string;
  /** tool_execution_start 的调用参数；只读它取路径/命令首行，不外泄。 */
  args?: unknown;
  result?: unknown;
  partialResult?: unknown;
  isError?: boolean;
  message?: { role?: string; content?: unknown };
};

/** 子会话消息的窄视图：打捞只读 role / content，不引 pi 自己的类型。 */
export type ChildMessage = {
  role?: string;
  content?: unknown;
};

export type SalvageInput = {
  messages: readonly ChildMessage[];
  elapsedMs: number;
  /** 停下时最后一个工具名，用来说明它卡在哪一步。 */
  step: string | null;
};

/** 打捞摘要里最多列几个路径：再多也没人看，路径本身也只是线索。 */
const SALVAGE_MAX_PATHS = 6;

/** 会落盘的调用。codemode 里包的写入看不到，只数直接调用。 */
const WRITE_TOOLS = new Set(["write", "edit"]);

/** 参数里带路径、能说明「它读到哪了」的调用。 */
const PATH_ARG_TOOLS = new Set(["read", "write", "edit", "grep", "ls"]);

type ToolCallView = { name: string; path?: string };

const contentParts = (content: unknown): unknown[] =>
  Array.isArray(content) ? content : [];

const argumentsOf = (part: unknown): Record<string, unknown> => {
  if (!part || typeof part !== "object") return {};
  const args = (part as { arguments?: unknown }).arguments;
  return args && typeof args === "object"
    ? (args as Record<string, unknown>)
    : {};
};

const pathOf = (
  name: string,
  args: Record<string, unknown>,
): string | undefined => {
  if (!PATH_ARG_TOOLS.has(name)) return undefined;
  // 只认真正的路径：grep 的 pattern 是检索表达式，列进 paths 会误导。
  const raw = args.path ?? args.glob;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
};

/** 子会话里的每一次工具调用，按发生顺序。 */
export function toolCallsOf(messages: readonly ChildMessage[]): ToolCallView[] {
  const calls: ToolCallView[] = [];
  for (const message of messages) {
    if (message?.role !== "assistant") continue;
    for (const part of contentParts(message.content)) {
      if (!part || typeof part !== "object") continue;
      const record = part as { type?: unknown; name?: unknown };
      if (record.type !== "toolCall" || typeof record.name !== "string") {
        continue;
      }
      calls.push({
        name: record.name,
        path: pathOf(record.name, argumentsOf(part)),
      });
    }
  }
  return calls;
}

/** 子会话最后一条有正文的 assistant 发言；没有就返回空串。 */
export function lastAssistantWords(messages: readonly ChildMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const text = extractAssistantText(message.content).trim();
    if (text) return text;
  }
  return "";
}

const countBy = (calls: readonly ToolCallView[]): string[] => {
  const counts = new Map<string, number>();
  for (const call of calls) {
    counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(
      (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
    )
    .map(([name, count]) => `${name} ${count}`);
};

/**
 * 打捞：把一个被停掉的子会话折成主会话能读的一段正文（纯函数）。
 *
 * 停掉的 run 以前只交回 `(no output)`。可子会话的真实产出不只有最后那句报告——
 * 它读过的文件、调过什么、有没有落过盘，都还在 messages 里。这里只做两件事：
 * 取它最后一句人话，和统计它的调用轨迹。**不取 thinking**：那是过程，不是结论，
 * 混进结果会让父会话把独白当发现。
 */
export function salvageFindings(input: SalvageInput): string {
  const calls = toolCallsOf(input.messages);
  const words = lastAssistantWords(input.messages);
  const writes = calls.filter((call) => WRITE_TOOLS.has(call.name)).length;

  const elapsed = formatElapsed(input.elapsedMs);
  const where = input.step ? `last tool: \`${input.step}\`` : "no tool yet";
  const lines = [`[stopped after ${elapsed}; ${where}]`];

  lines.push(
    words
      ? `last words:\n${words}`
      : "last words: none — the child never emitted assistant text.",
  );

  const breakdown = countBy(calls);
  lines.push(
    calls.length === 0
      ? "salvaged: 0 tool calls; no write/edit calls."
      : `salvaged: ${calls.length} tool calls (${breakdown.join(", ")}); ${
          writes === 0
            ? "no write/edit calls"
            : `${writes} write/edit call${writes === 1 ? "" : "s"}`
        }.`,
  );

  const paths: string[] = [];
  for (const call of [...calls].reverse()) {
    if (!call.path || paths.includes(call.path)) continue;
    paths.push(call.path);
    if (paths.length >= SALVAGE_MAX_PATHS) break;
  }
  if (paths.length > 0) {
    lines.push(`paths: ${paths.join(", ")}`);
  }

  return lines.join("\n");
}

/** 从 assistant message 的 content 里取纯文本，取不到返回空串。 */
export function extractAssistantText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const record = part as { type?: string; text?: unknown };
      return record.type === "text" && typeof record.text === "string"
        ? record.text
        : "";
    })
    .join("");
}

const TOOL_TARGET_MAX = 120;
const TOOL_OUTPUT_MAX = 600;

const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "subagent",
  "subagent_wait",
]);

const WRITE_FILE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "codemode",
]);

const EXEC_TOOL_NAMES: ReadonlySet<string> = new Set(["bash", "powershell"]);

export function permissionsOfTools(
  tools: readonly string[],
  network = false,
): RunPermissions {
  const networkAccess =
    network || tools.some((tool) => tool.startsWith("mcp__"));
  const capabilities: RunCapabilities = {
    writeFiles: tools.some((tool) => WRITE_FILE_TOOL_NAMES.has(tool)),
    execCommands: tools.some((tool) => EXEC_TOOL_NAMES.has(tool)),
    network: networkAccess,
  };
  const scope: PermissionScope =
    tools.every((tool) => READ_ONLY_TOOL_NAMES.has(tool)) &&
    !capabilities.writeFiles &&
    !capabilities.execCommands
      ? "read-only"
      : "read-write";
  return { scope, tools: [...tools], capabilities };
}

/** 子代理工具白名单只能收窄，不能越过父会话当前可用的工具。 */
export function clampToolsToParent(
  tools: readonly string[],
  parentTools: readonly string[],
): string[] {
  if (parentTools.length === 0) return [...tools];
  const allowed = new Set(parentTools);
  return tools.filter((tool) => allowed.has(tool));
}

const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

type ToolArgRecord = Record<string, unknown>;

const stringArg = (
  record: ToolArgRecord,
  keys: readonly string[],
): string | undefined => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
};

/** 工具调用参数里最能说明「在动哪」的那一段；认不出就不猜。 */
function summarizeToolTarget(
  toolName: string,
  args: unknown,
): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return undefined;
  }
  const record = args as ToolArgRecord;
  let raw: string | undefined;
  if (toolName === "grep") raw = stringArg(record, ["pattern", "path", "glob"]);
  else if (toolName === "find") raw = stringArg(record, ["pattern", "path"]);
  else if (toolName === "bash" || toolName === "powershell") {
    raw = stringArg(record, ["command", "cmd"]);
  } else {
    raw = stringArg(record, [
      "path",
      "file_path",
      "command",
      "pattern",
      "query",
      "url",
      "description",
    ]);
  }
  if (raw === undefined) {
    const keys = Object.keys(record);
    return keys.length === 0 ? undefined : `${keys[0]}`;
  }
  return truncateToColumns(oneLine(raw), TOOL_TARGET_MAX, "…");
}

function toolOutputText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const record = result as {
    content?: unknown;
    output?: unknown;
    text?: unknown;
  };
  if (Array.isArray(record.content)) {
    const text = record.content
      .map((part) => {
        if (!part || typeof part !== "object") return "";
        const item = part as { type?: unknown; text?: unknown };
        return item.type === "text" && typeof item.text === "string"
          ? item.text
          : "";
      })
      .join("\n");
    if (text.trim() !== "") return text;
  }
  if (typeof record.output === "string") return record.output;
  if (typeof record.text === "string") return record.text;
  return "";
}

const clipToolOutput = (text: string): string | undefined => {
  const normalized = text.trim();
  if (normalized === "") return undefined;
  return normalized.length > TOOL_OUTPUT_MAX
    ? `${normalized.slice(0, TOOL_OUTPUT_MAX - 1)}…`
    : normalized;
};

/**
 * 把 AgentSession 事件折成一行 transcript。
 * 只认工具开始/结束（给详情页过程与 step）和 assistant 收尾（给会话视图）。
 */
export function eventToTranscriptLine(
  event: LooseAgentEvent,
  now: number,
): TranscriptLine | null {
  if (event.type === "tool_execution_start" && event.toolName) {
    const target = summarizeToolTarget(event.toolName, event.args);
    const detailed = event.toolCallId !== undefined || target !== undefined;
    if (!detailed) {
      return { role: "tool", text: event.toolName, at: now };
    }
    return {
      role: "tool",
      text:
        target === undefined ? event.toolName : `${event.toolName} ${target}`,
      at: now,
      ...(event.toolCallId === undefined
        ? {}
        : { toolCallId: event.toolCallId }),
      toolName: event.toolName,
      ...(target === undefined ? {} : { target }),
      status: "running",
    };
  }

  if (event.type === "tool_execution_update" && event.toolName) {
    const output = clipToolOutput(toolOutputText(event.partialResult));
    if (output === undefined) return null;
    return {
      role: "tool",
      text: event.toolName,
      at: now,
      ...(event.toolCallId === undefined
        ? {}
        : { toolCallId: event.toolCallId }),
      toolName: event.toolName,
      status: "running",
      output,
    };
  }

  if (event.type === "tool_execution_end" && event.toolName) {
    const output = clipToolOutput(toolOutputText(event.result));
    return {
      role: "tool",
      text: event.toolName,
      at: now,
      ...(event.toolCallId === undefined
        ? {}
        : { toolCallId: event.toolCallId }),
      toolName: event.toolName,
      status: event.isError === true ? "error" : "done",
      ...(output === undefined ? {} : { output }),
    };
  }

  if (event.type === "message_end" && event.message?.role === "assistant") {
    const text = extractAssistantText(event.message.content).trim();
    if (text) return { role: "assistant", text, at: now };
  }

  return null;
}

const argsRecordOf = (args: unknown): Record<string, unknown> =>
  args !== null && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};

const stringArgOf = (
  args: Record<string, unknown>,
  key: string,
): string | undefined => {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

/** bash 的多行命令只取首个非空行：后面的 heredoc/续行不是进度，是噪音。 */
const bashCommandLabel = (
  args: Record<string, unknown>,
): string | undefined => {
  const command = stringArgOf(args, "command");
  if (command === undefined) return undefined;
  const firstLine = command
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return firstLine === undefined ? undefined : firstLine.replace(/\s+/g, " ");
};

/**
 * 给 widget 的一步标签：工具名 + 目标，如 `read app/widget/BgTaskBar.tsx`、
 * `bash make server-test`。只有工具名时读者看不出它在动哪一块。
 * 目标来源和打捞路径同一口径（`pathOf`）；grep 只报路径/glob 不报 pattern；
 * codemode 的代码参数不进标签。非工具事件返回 null。
 */
/** step 标签列数上限：widget 右列还会截到 40 列，这里先封顶长 bash 命令/长路径。 */
const STEP_LABEL_MAX_COLS = 48;

/**
 * 绝对路径落在 cwd 下时相对化：`/Users/…/repo/server/agentd/src` 在 widget 里
 * 只剩得下共有前缀，尾部的文件名/分区全被截掉；相对路径同场合仍可读，
 * 也顺带把右列压短、给任务列让出预算。cwd 之外的路径原样保留，不猜相对关系。
 */
function relativizeToCwd(target: string, cwd?: string): string {
  if (cwd === undefined || !target.startsWith("/")) return target;
  const root = cwd.length > 1 && cwd.endsWith("/") ? cwd.slice(0, -1) : cwd;
  if (target === root) return ".";
  return target.startsWith(`${root}/`) ? target.slice(root.length + 1) : target;
}

export function toolStepLabel(
  event: LooseAgentEvent,
  cwd?: string,
): string | null {
  if (event.type !== "tool_execution_start" || !event.toolName) return null;
  const args = argsRecordOf(event.args);
  // find 的 glob 在 pattern、path 常缺省：pattern ?? path ?? glob。
  const pathTarget =
    pathOf(event.toolName, args) ??
    (event.toolName === "find"
      ? (stringArgOf(args, "pattern") ??
        stringArgOf(args, "path") ??
        stringArgOf(args, "glob"))
      : undefined);
  const target =
    pathTarget !== undefined
      ? relativizeToCwd(pathTarget, cwd)
      : event.toolName === "bash"
        ? bashCommandLabel(args)
        : undefined;
  const label =
    target === undefined ? event.toolName : `${event.toolName} ${target}`;
  // 路径型目标中截保尾：头截到 48 列时 basename 已掉在截断点外（cwd 外长路径）。
  return target?.includes("/")
    ? truncateMiddleToColumns(label, STEP_LABEL_MAX_COLS)
    : truncateToColumns(label, STEP_LABEL_MAX_COLS);
}
