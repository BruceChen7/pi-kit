import { describe, expect, it } from "vitest";
import {
  DEFAULT_WEB_SEARCH_SETTINGS,
  formatSettings,
  normalizeSettings,
} from "./settings.js";

describe("normalizeSettings", () => {
  it("defaults the provider to auto", () => {
    expect(normalizeSettings({}).provider).toBe("auto");
    expect(DEFAULT_WEB_SEARCH_SETTINGS.provider).toBe("auto");
  });

  it("persists supported providers", () => {
    expect(normalizeSettings({ provider: "opencli" }).provider).toBe("opencli");
    expect(normalizeSettings({ provider: "deepseek" }).provider).toBe(
      "deepseek",
    );
  });

  it("falls back to auto for unknown or removed providers", () => {
    expect(normalizeSettings({ provider: "serpapi" }).provider).toBe("auto");
    expect(normalizeSettings({ provider: "codex" }).provider).toBe("auto");
  });

  it("normalizes legacy defuddle modes to on", () => {
    for (const value of ["on", "direct", "fallback", "both"]) {
      expect(normalizeSettings({ defuddleMode: value }).defuddleMode).toBe(
        "on",
      );
    }
    expect(normalizeSettings({ defuddleMode: "off" }).defuddleMode).toBe("off");
  });

  it("drops removed legacy fields", () => {
    const normalized = normalizeSettings({
      codexModel: "gpt-5.5",
      fastTimeoutMs: 1_000,
      deepQueryBudget: 99,
      defaultMaxSources: 8,
    });

    expect(normalized).toEqual(DEFAULT_WEB_SEARCH_SETTINGS);
  });

  it("clamps defuddle timeout and source budgets", () => {
    const normalized = normalizeSettings({
      fastMaxSources: 99,
      deepMaxSources: 0,
      defuddleTimeoutMs: 1_000,
    });

    expect(normalized.fastMaxSources).toBe(
      DEFAULT_WEB_SEARCH_SETTINGS.fastMaxSources,
    );
    expect(normalized.deepMaxSources).toBe(
      DEFAULT_WEB_SEARCH_SETTINGS.deepMaxSources,
    );
    expect(normalized.defuddleTimeoutMs).toBe(
      DEFAULT_WEB_SEARCH_SETTINGS.defuddleTimeoutMs,
    );
  });
});

describe("formatSettings", () => {
  it("shows provider, defaults, and defuddle behavior", () => {
    const output = formatSettings(DEFAULT_WEB_SEARCH_SETTINGS);

    expect(output).toContain("Provider: auto");
    expect(output).toContain("Default mode: fast");
    expect(output).toContain("Mode: on");
    expect(output).toContain("Timeout: 45s (45000 ms)");
  });
});
