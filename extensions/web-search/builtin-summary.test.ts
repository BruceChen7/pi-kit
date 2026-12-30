import { describe, expect, it } from "vitest";
import { createBuiltinSummaryCompletion } from "./builtin-summary.js";

const request = {
  systemPrompt: "system",
  userPrompt: "user",
  maxTokens: 1200,
};

type SummaryContext = Parameters<typeof createBuiltinSummaryCompletion>[0];

function context(value: unknown): SummaryContext {
  return value as SummaryContext;
}

describe("createBuiltinSummaryCompletion", () => {
  it("fails clearly when no Pi model is active", async () => {
    const completeSummary = createBuiltinSummaryCompletion(
      context({
        model: undefined,
        modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true }) },
      }),
    );

    await expect(completeSummary(request)).rejects.toThrow(
      /No active Pi model/,
    );
  });

  it("fails clearly when the active model has no credentials", async () => {
    const completeSummary = createBuiltinSummaryCompletion(
      context({
        model: {
          provider: "opencode-go",
          id: "deepseek-v4.1-flash",
        },
        modelRegistry: {
          getApiKeyAndHeaders: async () => ({
            ok: false,
            error: "no credentials",
          }),
        },
      }),
    );

    await expect(completeSummary(request)).rejects.toThrow(
      /No credentials available for the active Pi model opencode-go\/deepseek-v4\.1-flash/,
    );
  });
});
