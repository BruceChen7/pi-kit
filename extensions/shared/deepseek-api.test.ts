import { describe, expect, it } from "vitest";
import {
  findDeepSeekApiKeys,
  parseDeepSeekErrorMessage,
} from "./deepseek-api.js";

describe("findDeepSeekApiKeys", () => {
  it("lists every distinct key source in priority order", async () => {
    const keys = await findDeepSeekApiKeys({
      getApiKeyForProvider: async () => "registry-key",
      env: {
        ANTHROPIC_AUTH_TOKEN: "anthropic-key",
        DEEPSEEK_API_KEY: "deepseek-key",
      },
    });

    expect(keys).toEqual([
      { apiKey: "registry-key", source: "model_registry" },
      { apiKey: "anthropic-key", source: "ANTHROPIC_AUTH_TOKEN" },
      { apiKey: "deepseek-key", source: "DEEPSEEK_API_KEY" },
    ]);
  });

  it("deduplicates identical keys from different sources", async () => {
    const keys = await findDeepSeekApiKeys({
      getApiKeyForProvider: async () => "same-key",
      env: { DEEPSEEK_API_KEY: "  same-key  " },
    });

    expect(keys).toEqual([{ apiKey: "same-key", source: "model_registry" }]);
  });

  it("trims values and skips empty keys", async () => {
    const keys = await findDeepSeekApiKeys({
      env: { ANTHROPIC_AUTH_TOKEN: "   ", DEEPSEEK_API_KEY: "  k  " },
    });

    expect(keys).toEqual([{ apiKey: "k", source: "DEEPSEEK_API_KEY" }]);
  });

  it("returns an empty list when no key source is configured", async () => {
    await expect(findDeepSeekApiKeys({ env: {} })).resolves.toEqual([]);
  });
});

describe("parseDeepSeekErrorMessage", () => {
  it("reads the nested error message", () => {
    expect(
      parseDeepSeekErrorMessage(
        '{"error":{"message":"Insufficient Balance (request_id: abc)"}}',
      ),
    ).toBe("Insufficient Balance (request_id: abc)");
  });

  it("returns undefined for empty or malformed bodies", () => {
    expect(parseDeepSeekErrorMessage("")).toBeUndefined();
    expect(parseDeepSeekErrorMessage("not json")).toBeUndefined();
    expect(
      parseDeepSeekErrorMessage('{"error":{"message":"  "}}'),
    ).toBeUndefined();
  });
});
