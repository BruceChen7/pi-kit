import { describe, expect, it } from "vitest";
import {
  ledgerEntriesOf,
  MAX_RESTORABLE_RUNS,
  RUN_LEDGER_ENTRY_TYPE,
  type RunLedgerEntry,
  renderUnsettled,
  restorableRunsFromLedger,
  toLedgerEntry,
  truncateTask,
  unsettledRuns,
} from "./ledger.ts";

const entry = (
  runId: string,
  event: RunLedgerEntry["event"],
  at: number,
  agent = "explore",
  task = "count dirs",
): RunLedgerEntry => ({ runId, event, agent, task, at });

const customEntry = (data: unknown) => ({
  type: "custom",
  customType: RUN_LEDGER_ENTRY_TYPE,
  data,
});

describe("truncateTask / toLedgerEntry", () => {
  it("keeps a short task as-is", () => {
    expect(truncateTask("count dirs")).toBe("count dirs");
  });

  it("truncates a long task and marks it", () => {
    const task = "x".repeat(200);
    const truncated = truncateTask(task, 20);

    expect(truncated).toHaveLength(20);
    expect(truncated.endsWith("…")).toBe(true);
  });

  it("stores the task摘要 and the result size, not the result text", () => {
    const built = toLedgerEntry({
      runId: "r1",
      event: "settled",
      agent: "explore",
      task: "count dirs",
      at: 5,
      resultChars: 120,
    });

    expect(built).toEqual({
      runId: "r1",
      event: "settled",
      agent: "explore",
      task: "count dirs",
      at: 5,
      resultChars: 120,
    });
    expect(JSON.stringify(built)).not.toContain("resultText");
  });

  it("stores an explicit title when present and omits it when absent", () => {
    const withTitle = toLedgerEntry({
      runId: "r1",
      event: "start",
      agent: "reviewer",
      task: "你是一个只读复盘视角（判断），在给一次会话取证。……长 prompt",
      title: "判断维度取证",
      at: 5,
    });
    expect(withTitle.title).toBe("判断维度取证");

    const without = toLedgerEntry({
      runId: "r2",
      event: "start",
      agent: "reviewer",
      task: "做取证",
      title: "",
      at: 6,
    });
    expect(without).not.toHaveProperty("title");
  });
});

describe("ledgerEntriesOf", () => {
  it("keeps only this extension's entries", () => {
    const entries = ledgerEntriesOf([
      customEntry({
        runId: "r1",
        event: "start",
        agent: "explore",
        task: "t",
        at: 1,
      }),
      { type: "custom", customType: "something-else", data: {} },
      { type: "message", data: {} },
      "not an entry",
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.runId).toBe("r1");
  });

  it("drops entries with an unknown event or no runId", () => {
    expect(
      ledgerEntriesOf([
        customEntry({ runId: "r1", event: "exploded", at: 1 }),
        customEntry({ event: "start", at: 1 }),
        customEntry({ runId: "", event: "start", at: 1 }),
      ]),
    ).toEqual([]);
  });

  it("fills in defaults for missing agent/task/at", () => {
    expect(
      ledgerEntriesOf([customEntry({ runId: "r1", event: "start" })]),
    ).toEqual([
      { runId: "r1", event: "start", agent: "unknown", task: "", at: 0 },
    ]);
  });

  it("reads an optional title and tolerates missing or non-string titles", () => {
    const entries = ledgerEntriesOf([
      customEntry({
        runId: "r1",
        event: "start",
        task: "t",
        title: "判断维度取证",
        at: 1,
      }),
      customEntry({ runId: "r2", event: "start", title: 42, at: 2 }),
    ]);

    expect(entries[0]?.title).toBe("判断维度取证");
    expect(entries[1]).not.toHaveProperty("title");
  });
});

describe("unsettledRuns", () => {
  it("lists a run that never closed", () => {
    expect(unsettledRuns([entry("r1", "start", 10)])).toEqual([
      { runId: "r1", agent: "explore", task: "count dirs", startedAt: 10 },
    ]);
  });

  it.each(["settled", "failed", "stopped"] as const)(
    "drops a run closed by %s",
    (event) => {
      expect(
        unsettledRuns([entry("r1", "start", 10), entry("r1", event, 20)]),
      ).toEqual([]);
    },
  );

  it("keeps a run that only reported an intermediate answer", () => {
    const [run] = unsettledRuns([
      entry("r1", "start", 10),
      entry("r1", "intermediate", 20),
    ]);

    expect(run).toMatchObject({ runId: "r1", lastIntermediateAt: 20 });
  });

  it("orders by start time and ignores unrelated runs", () => {
    const runs = unsettledRuns([
      entry("late", "start", 30),
      entry("early", "start", 10),
      entry("done", "start", 5),
      entry("done", "settled", 6),
    ]);

    expect(runs.map((run) => run.runId)).toEqual(["early", "late"]);
  });

  it("uses the last start for a reused run id", () => {
    const runs = unsettledRuns([
      entry("r1", "start", 10, "explore", "first try"),
      entry("r1", "settled", 11),
      entry("r1", "start", 20, "explore", "second try"),
    ]);

    expect(runs).toEqual([
      { runId: "r1", agent: "explore", task: "second try", startedAt: 20 },
    ]);
  });
});

describe("restorableRunsFromLedger", () => {
  it("restores a settled run as done with its time window and title", () => {
    const runs = restorableRunsFromLedger([
      {
        runId: "r1",
        event: "start",
        agent: "reviewer",
        task: "review diff",
        title: "diff review",
        at: 10,
      },
      entry("r1", "settled", 20, "reviewer", "review diff"),
    ]);

    expect(runs).toEqual([
      {
        runId: "r1",
        agent: "reviewer",
        task: "review diff",
        title: "diff review",
        status: "done",
        startedAt: 10,
        endedAt: 20,
      },
    ]);
  });

  it.each(["stopped", "failed"] as const)(
    "restores a run closed by %s under its own status",
    (event) => {
      const [run] = restorableRunsFromLedger([
        entry("r1", "start", 10),
        entry("r1", event, 20),
      ]);

      expect(run).toMatchObject({ status: event, startedAt: 10, endedAt: 20 });
    },
  );

  it("restores a run whose session died while it was open as stopped", () => {
    expect(
      restorableRunsFromLedger([
        entry("r1", "start", 10),
        entry("r1", "intermediate", 25),
      ]),
    ).toEqual([
      {
        runId: "r1",
        agent: "explore",
        task: "count dirs",
        status: "stopped",
        startedAt: 10,
        endedAt: 25,
      },
    ]);
  });

  it("ignores a resolving event with no start and uses the last start for a reused id", () => {
    const runs = restorableRunsFromLedger([
      entry("ghost", "settled", 5),
      entry("r1", "start", 10),
      entry("r1", "settled", 11),
      entry("r1", "start", 20, "explore", "second try"),
    ]);

    expect(runs).toEqual([
      {
        runId: "r1",
        agent: "explore",
        task: "second try",
        status: "stopped",
        startedAt: 20,
        endedAt: 20,
      },
    ]);
  });

  it("keeps only the most recent runs up to the limit", () => {
    const entries: RunLedgerEntry[] = [];
    for (let index = 0; index < 25; index += 1) {
      entries.push(entry(`r${index}`, "start", 100 + index));
      entries.push(entry(`r${index}`, "settled", 200 + index));
    }

    const runs = restorableRunsFromLedger(entries);

    expect(runs).toHaveLength(MAX_RESTORABLE_RUNS);
    expect(runs[0]?.runId).toBe("r5");
    expect(runs.at(-1)?.runId).toBe("r24");
  });
});

describe("renderUnsettled", () => {
  it("says nothing when every run settled", () => {
    expect(renderUnsettled([])).toBe("");
  });

  it("names the runs, the missing session, and the two choices", () => {
    const text = renderUnsettled([
      { runId: "r1", agent: "explore", task: "count dirs", startedAt: 10 },
      {
        runId: "r2",
        agent: "reviewer",
        task: "review auth",
        startedAt: 20,
        lastIntermediateAt: 25,
      },
    ]);

    expect(text).toContain("2 subagent run(s)");
    expect(text).toContain("- r1 explore: count dirs");
    expect(text).toContain("中间回答");
    expect(text).toContain("Nothing was resumed");
  });

  it("prefers the explicit title over the stored task text", () => {
    const text = renderUnsettled([
      {
        runId: "r1",
        agent: "reviewer",
        task: "你是一个只读复盘视角（判断），在给一次会话做 retro 取证，你没看过主对话",
        title: "判断维度取证",
        startedAt: 10,
      },
    ]);

    expect(text).toContain("- r1 reviewer: 判断维度取证");
    expect(text).not.toContain("只读复盘视角");
  });
});
