export const RUN_LEDGER_ENTRY_TYPE = "pi-kit-subagent-run";

export type RunLedgerEvent =
  | "start"
  | "settled"
  | "intermediate"
  | "failed"
  | "stopped";

export type RunLedgerEntry = {
  runId: string;
  event: RunLedgerEvent;
  agent: string;
  task: string;
  /** 显式短标题（admit 已归一化）；旧条目无此字段，读时容忍缺失。 */
  title?: string;
  at: number;
  resultChars?: number;
};

export type UnsettledRun = {
  runId: string;
  agent: string;
  task: string;
  title?: string;
  startedAt: number;
  lastIntermediateAt?: number;
};

const resolvesRun = (event: RunLedgerEvent): boolean =>
  event === "settled" || event === "failed" || event === "stopped";

export const truncateTask = (task: string, limit = 160): string =>
  task.length > limit ? `${task.slice(0, limit - 1)}…` : task;

export const toLedgerEntry = (input: {
  runId: string;
  event: RunLedgerEvent;
  agent: string;
  task: string;
  title?: string;
  at: number;
  resultChars?: number;
}): RunLedgerEntry => ({
  runId: input.runId,
  event: input.event,
  agent: input.agent,
  task: truncateTask(input.task),
  ...(input.title === undefined || input.title === ""
    ? {}
    : { title: input.title }),
  at: input.at,
  ...(input.resultChars === undefined
    ? {}
    : { resultChars: input.resultChars }),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const EVENT_VALUES: readonly RunLedgerEvent[] = [
  "start",
  "settled",
  "intermediate",
  "failed",
  "stopped",
];

const isLedgerEvent = (value: unknown): value is RunLedgerEvent =>
  typeof value === "string" &&
  (EVENT_VALUES as readonly string[]).includes(value);

export const ledgerEntriesOf = (
  entries: readonly unknown[],
): RunLedgerEntry[] =>
  entries.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    if (entry.type !== "custom" || entry.customType !== RUN_LEDGER_ENTRY_TYPE) {
      return [];
    }
    const data = entry.data;
    if (!isRecord(data)) return [];
    const { runId, event, agent, task, title, at, resultChars } = data;
    if (typeof runId !== "string" || runId === "") return [];
    if (!isLedgerEvent(event)) return [];
    return [
      {
        runId,
        event,
        agent: typeof agent === "string" ? agent : "unknown",
        task: typeof task === "string" ? task : "",
        ...(typeof title === "string" && title !== "" ? { title } : {}),
        at: typeof at === "number" ? at : 0,
        ...(typeof resultChars === "number" ? { resultChars } : {}),
      },
    ];
  });

export const unsettledRuns = (
  entries: readonly RunLedgerEntry[],
): UnsettledRun[] => {
  const open = new Map<string, UnsettledRun>();

  for (const entry of entries) {
    if (entry.event === "start") {
      open.set(entry.runId, {
        runId: entry.runId,
        agent: entry.agent,
        task: entry.task,
        ...(entry.title === undefined ? {} : { title: entry.title }),
        startedAt: entry.at,
      });
      continue;
    }
    if (entry.event === "intermediate") {
      const run = open.get(entry.runId);
      if (run !== undefined) run.lastIntermediateAt = entry.at;
      continue;
    }
    if (resolvesRun(entry.event)) {
      open.delete(entry.runId);
    }
  }

  return [...open.values()].sort(
    (left, right) => left.startedAt - right.startedAt,
  );
};

export const MAX_RESTORABLE_RUNS = 20;

export type RestorableRun = {
  runId: string;
  agent: string;
  task: string;
  title?: string;
  status: "done" | "failed" | "stopped";
  startedAt: number;
  endedAt: number;
};

/**
 * 重启后 state 的重建口径：ledger 里出现过的 run 重新可达。
 * 已收敛的按自己终态回来；没收敛的（进程死时还开着）在重启后只可能是
 * stopped —— 子会话已经没了。按结束时间只保留最近若干个，
 * 免得长会话的旧条目把状态与快照撑爆。
 */
export const restorableRunsFromLedger = (
  entries: readonly RunLedgerEntry[],
  limit: number = MAX_RESTORABLE_RUNS,
): RestorableRun[] => {
  type Acc = {
    base: Omit<RestorableRun, "status" | "endedAt">;
    status: RestorableRun["status"];
    endedAt?: number;
    lastAt: number;
  };
  const byId = new Map<string, Acc>();
  for (const entry of entries) {
    if (entry.event === "start") {
      byId.set(entry.runId, {
        base: {
          runId: entry.runId,
          agent: entry.agent,
          task: entry.task,
          ...(entry.title === undefined ? {} : { title: entry.title }),
          startedAt: entry.at,
        },
        status: "stopped",
        lastAt: entry.at,
      });
      continue;
    }
    const acc = byId.get(entry.runId);
    if (acc === undefined) continue;
    acc.lastAt = Math.max(acc.lastAt, entry.at);
    if (entry.event === "settled") {
      acc.status = "done";
      acc.endedAt = entry.at;
    } else if (entry.event === "failed" || entry.event === "stopped") {
      acc.status = entry.event;
      acc.endedAt = entry.at;
    }
  }
  return [...byId.values()]
    .map((acc) => ({
      ...acc.base,
      status: acc.status,
      endedAt: acc.endedAt ?? acc.lastAt,
    }))
    .sort(
      (left, right) =>
        left.endedAt - right.endedAt || left.startedAt - right.startedAt,
    )
    .slice(-Math.max(0, limit));
};

export const renderUnsettled = (runs: readonly UnsettledRun[]): string => {
  if (runs.length === 0) return "";
  const lines = runs.map((run) => {
    const half =
      run.lastIntermediateAt === undefined
        ? ""
        : "（上次给了中间回答，没有结算）";
    const label = run.title ?? run.task;
    return `- ${run.runId} ${run.agent}: ${label}${half}`;
  });
  return [
    `${runs.length} subagent run(s) from the previous session never settled:`,
    ...lines,
    "Their sessions are gone; re-run the task or drop it. Nothing was resumed.",
  ].join("\n");
};
