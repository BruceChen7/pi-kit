import { describe, expect, it } from "vitest";

import { type ChildSessionStats, childUsageRecord } from "./usage.js";

const stats = (over: Partial<ChildSessionStats["tokens"]> = {}, cost = 0) => ({
  tokens: {
    input: 100,
    output: 50,
    cacheRead: 20,
    cacheWrite: 10,
    total: 180,
    ...over,
  },
  cost,
});

describe("childUsageRecord", () => {
  it("maps child session totals onto the usage record", () => {
    expect(
      childUsageRecord({
        stats: stats(undefined, 0.25),
        provider: "anthropic",
        model: "claude-opus-5.5",
        note: "reviewer (run-1)",
      }),
    ).toEqual({
      kind: "subagent",
      provider: "anthropic",
      model: "claude-opus-5.5",
      usage: {
        input: 100,
        output: 50,
        cacheRead: 20,
        cacheWrite: 10,
        totalTokens: 180,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
      },
      note: "reviewer (run-1)",
    });
  });

  it("falls back to unknown when the child never resolved a model", () => {
    const record = childUsageRecord({
      stats: stats({ total: 1 }),
      provider: undefined,
      model: undefined,
      note: "general (run-2)",
    });

    expect(record?.provider).toBe("unknown");
    expect(record?.model).toBe("unknown");
  });

  it("returns null when the child consumed nothing", () => {
    expect(
      childUsageRecord({
        stats: stats({
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
        }),
        provider: "anthropic",
        model: "claude-opus-5.5",
        note: "reviewer (run-3)",
      }),
    ).toBeNull();
  });

  it("reports provider cost even when no tokens were counted", () => {
    expect(
      childUsageRecord({
        stats: stats(
          { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          1.5,
        ),
        provider: "openai",
        model: "gpt-6.3-astra",
        note: "general (run-4)",
      })?.usage.cost.total,
    ).toBe(1.5);
  });
});
