import { describe, expect, it } from "vitest";
import {
  findDeepSeekApiKey,
  parseDeepSeekErrorMessage,
} from "./deepseek-api.js";

describe("findDeepSeekApiKey", () => {
  it("prefers the model registry key over environment variables", async () => {
    const found = await findDeepSeekApiKey({
      getApiKeyForProvider: async () => "registry-key",
      env: {
        ANTHROPIC_AUTH_TOKEN: "anthropic-key",
        DEEPSEEK_API_KEY: "deepseek-key",
      },
    });

    expect(found).toEqual({ apiKey: "registry-key", source: "model_registry" });
  });

  it("falls back to ANTHROPIC_AUTH_TOKEN before DEEPSEEK_API_KEY", async () => {
    const found = await findDeepSeekApiKey({
      getApiKeyForProvider: async () => undefined,
      env: {
        ANTHROPIC_AUTH_TOKEN: "anthropic-key",
        DEEPSEEK_API_KEY: "deepseek-key",
      },
    });

    expect(found).toEqual({
      apiKey: "anthropic-key",
      source: "ANTHROPIC_AUTH_TOKEN",
    });
  });

  it("uses DEEPSEEK_API_KEY last and trims values", async () => {
    const found = await findDeepSeekApiKey({
      env: { DEEPSEEK_API_KEY: "  deepseek-key  " },
    });

    expect(found).toEqual({
      apiKey: "deepseek-key",
      source: "DEEPSEEK_API_KEY",
    });
  });

  it("returns undefined when no key source is configured", async () => {
    await expect(findDeepSeekApiKey({ env: {} })).resolves.toBeUndefined();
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
