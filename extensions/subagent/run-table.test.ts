import { describe, expect, it } from "vitest";
import { admit, createState, settle } from "./core.ts";
import { createRunTable } from "./run-table.ts";

const admitted = () =>
  admit(
    createState(),
    { runId: "a1", agent: "explore", task: "look", background: true },
    4,
    1000,
  ).state;

describe("createRunTable", () => {
  it("keeps run data and per-run resources in one record across pure transitions", () => {
    const table = createRunTable();
    table.apply(admitted());
    const record = table.record("a1");
    expect(record).toBeDefined();
    if (record === undefined) return;
    record.inflight = true;
    record.awaited = true;
    record.delivered = true;
    record.injected = true;

    table.apply(
      settle(
        table.state(),
        { runId: "a1", status: "done", resultText: "ok" },
        4,
        2000,
      ),
    );
    const settled = table.record("a1");
    expect(settled?.run.status).toBe("done");
    expect(settled?.inflight).toBe(true);
    expect(settled?.awaited).toBe(true);
    expect(settled?.delivered).toBe(true);
    expect(settled?.injected).toBe(true);

    table.clearResources("a1");
    expect(settled?.inflight).toBe(true);
    expect(settled?.delivered).toBe(true);
    expect(table.record("a1")?.run.status).toBe("done");
  });

  it("reset clears lifecycle flags and seeds restored runs", () => {
    const table = createRunTable();
    table.apply(admitted());
    const record = table.record("a1");
    if (record) record.delivered = true;
    table.reset([
      {
        runId: "old",
        agent: "reviewer",
        task: "prev",
        status: "stopped",
        startedAt: 1,
        endedAt: 2,
        step: null,
        lastEventAt: 2,
        transcript: [],
        background: true,
      },
    ]);
    expect(table.run("a1")).toBeUndefined();
    expect(table.run("old")?.status).toBe("stopped");
    expect(table.record("old")).toMatchObject({
      delivered: false,
      awaited: false,
      injected: false,
    });
  });
});
