import { describe, expect, it } from "vitest";
import {
  beginUserTurn,
  clearPendingHandoff,
  failEmbedding,
  finishEmbeddingCycle,
  handoffStartupLoaded,
  initialMemorySessionState,
  recordCompactionHandoff,
  recordRecallHits,
  recordRetrievedOutcome,
  recordUpsertResult,
  requestEmbedding,
  shutdownSession,
  startSession,
  takePendingHandoff,
  takeSettleReminder,
} from "./session-state.ts";

describe("memory session state", () => {
  it("starts a fresh session without leaking previous startup handoff", () => {
    let state = startSession(initialMemorySessionState(), {
      sessionId: "s1",
      projectKey: "/p1",
    });
    state = handoffStartupLoaded(state, "old handoff");
    state = startSession(state, { sessionId: "s2", projectKey: "/p2" });
    const result = takePendingHandoff(state);
    expect(result.handoff).toBeUndefined();
    expect(result.state.handoff.startup).toBeNull();
    expect(result.state.sessionId).toBe("s2");
    expect(result.state.projectKey).toBe("/p2");
  });

  it("ignores late startup handoff from another session epoch or after wakeup", () => {
    let state = startSession(initialMemorySessionState(), {
      sessionId: "s1",
      projectKey: null,
    });
    const epoch = state.sessionEpoch;
    state = startSession(state, { sessionId: "s2", projectKey: null });
    state = handoffStartupLoaded(state, "old", epoch);
    expect(state.handoff.startup).toBeNull();
    state = handoffStartupLoaded(state, "current", state.sessionEpoch);
    const taken = takePendingHandoff(state);
    expect(taken.handoff).toBe("current");
    state = handoffStartupLoaded(taken.state, "late", state.sessionEpoch);
    expect(state.handoff.startup).toBe("current");
  });

  it("takes startup handoff once and pending compaction handoff first", () => {
    let state = startSession(initialMemorySessionState(), {
      sessionId: "s1",
      projectKey: null,
    });
    state = handoffStartupLoaded(state, "startup");
    state = recordCompactionHandoff(state, "compacted");
    let result = takePendingHandoff(state);
    expect(result.handoff).toBe("compacted");
    expect(result.state.handoff.wakeupDone).toBe(true);
    result = takePendingHandoff(result.state);
    expect(result.handoff).toBeUndefined();
    state = clearPendingHandoff(result.state);
    expect(takePendingHandoff(state).handoff).toBeUndefined();
  });

  it("excludes only previous-turn hits and drops old injection records", () => {
    let state = startSession(initialMemorySessionState(), {
      sessionId: "s1",
      projectKey: null,
    });
    let turn = beginUserTurn(state);
    expect(turn.excludeIds).toEqual([]);
    state = recordRecallHits(turn.state, [{ id: 7 }]);
    expect(state.recall.injected).toEqual([[7, 1]]);
    expect(state.recall.retrievedIds).toEqual([7]);

    turn = beginUserTurn(state);
    expect(turn.excludeIds).toEqual([7]);
    expect(turn.state.recall.injected).toEqual([]);
    expect(turn.state.recall.retrievedIds).toEqual([]);
    state = recordRecallHits(turn.state, [{ id: 8 }]);
    turn = beginUserTurn(state);
    expect(turn.excludeIds).toEqual([8]);
    expect(turn.state.recall.turnCount).toBe(3);
  });

  it("tracks retrieved ids and upsert failures/provisional state", () => {
    let state = initialMemorySessionState();
    state = recordRetrievedOutcome(state, {
      tool: "memory_section",
      id: 3,
    });
    state = recordRetrievedOutcome(state, {
      hits: [{ id: 4 }, { id: 3 }],
      nodes: [{ id: 5 }],
    });
    expect(state.recall.retrievedIds).toEqual([3, 4, 5]);

    state = recordUpsertResult(
      state,
      { claim: "失败命题" },
      { ok: false, text: "boom", data: { error: "duplicate" } },
    );
    expect(state.settle.failures).toEqual([
      { key: "claim:失败命题", claim: "失败命题", error: "duplicate" },
    ]);
    state = recordUpsertResult(
      state,
      { claim: "失败命题" },
      { ok: true, data: { id: 9, claim: "失败命题", provisional: 2 } },
    );
    expect(state.settle.failures).toEqual([]);
    expect(state.settle.dirtyProvisional).toEqual([
      { id: 9, claim: "失败命题" },
    ]);
    state = recordUpsertResult(
      state,
      { id: 9, claim: "失败命题" },
      { ok: true, data: { id: 9, claim: "失败命题", provisional: 0 } },
    );
    expect(state.settle.dirtyProvisional).toEqual([]);
  });

  it("reminds once per run and clears the settle queues", () => {
    let state = initialMemorySessionState();
    state = recordUpsertResult(
      state,
      { claim: "x" },
      { ok: false, text: "err", data: {} },
    );
    const reminded = takeSettleReminder(state);
    expect(reminded.lines[0]).toContain("补提");
    expect(reminded.lines[1]).toContain("x");
    expect(reminded.state.settle.failures).toEqual([]);
    const second = takeSettleReminder(reminded.state);
    expect(second.lines).toEqual([]);
    const next = beginUserTurn(shutdownSession(reminded.state));
    expect(next.state.settle.reminded).toBe(false);
  });

  it("moves the embedding backfill state machine explicitly", () => {
    let state = initialMemorySessionState();
    let step = requestEmbedding(state);
    expect(step.start).toBe(true);
    expect(step.state.embedding).toBe("running");
    state = step.state;
    step = requestEmbedding(state);
    expect(step.start).toBe(false);
    expect(step.state.embedding).toBe("queued");
    state = step.state;
    const cycle = finishEmbeddingCycle(state);
    expect(cycle.again).toBe(true);
    expect(cycle.state.embedding).toBe("running");
    const done = finishEmbeddingCycle(cycle.state);
    expect(done.again).toBe(false);
    expect(done.state.embedding).toBe("idle");
    const failed = failEmbedding(requestEmbedding(done.state).state);
    expect(failed.retry).toBe(false);
    expect(failed.state.embedding).toBe("idle");
    const queuedFailure = failEmbedding({
      ...failed.state,
      embedding: "queued",
    });
    expect(queuedFailure.retry).toBe(true);
    expect(queuedFailure.state.embedding).toBe("running");
  });
});
