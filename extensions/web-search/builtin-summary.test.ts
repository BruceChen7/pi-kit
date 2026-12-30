import http from "node:http";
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

  it("explicitly disables thinking even when the model catalog marks off unsupported", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        requests.push(JSON.parse(raw) as Record<string, unknown>);
        const chunk = (delta: unknown, finishReason: string | null) =>
          `data: ${JSON.stringify({
            id: "1",
            object: "chat.completion.chunk",
            created: 0,
            model: "deepseek-v4.1-flash",
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(chunk({ role: "assistant", content: "Answer [1]." }, null));
        res.write(chunk({}, "stop"));
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("test server has no port");
    }

    try {
      const completeSummary = createBuiltinSummaryCompletion(
        context({
          model: {
            id: "deepseek-v4.1-flash",
            name: "DeepSeek V4.1 Flash",
            api: "openai-completions",
            provider: "opencode-go",
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 100_000,
            maxTokens: 1000,
            compat: {
              supportsStore: false,
              supportsStrictMode: true,
              maxTokensField: "max_tokens",
              requiresReasoningContentOnAssistantMessages: true,
              thinkingFormat: "deepseek",
            },
            thinkingLevelMap: {
              off: null,
              low: "low",
              high: "high",
              max: "max",
            },
          },
          modelRegistry: {
            getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }),
          },
        }),
      );

      const text = await completeSummary(request);

      expect(text).toBe("Answer [1].");
      expect(requests).toHaveLength(1);
      expect(requests[0]?.thinking).toEqual({ type: "disabled" });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
