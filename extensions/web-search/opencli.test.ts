import { describe, expect, it, vi } from "vitest";
import {
  buildOpenCliReadArgs,
  buildOpenCliSearchArgs,
  parseOpenCliSearchResults,
  readPageWithOpenCli,
  stripOpenCliNotices,
} from "./opencli.js";

describe("buildOpenCliSearchArgs", () => {
  it("builds JSON search commands for each adapter with adapter-specific limits", () => {
    expect(
      buildOpenCliSearchArgs("google", "node lts", { limit: 200 }),
    ).toEqual([
      "google",
      "search",
      "node lts",
      "--limit",
      "100",
      "--format",
      "json",
    ]);
    expect(
      buildOpenCliSearchArgs("duckduckgo", "node lts", { limit: 25 }),
    ).toEqual([
      "duckduckgo",
      "search",
      "node lts",
      "--limit",
      "10",
      "--format",
      "json",
    ]);
    expect(buildOpenCliSearchArgs("brave", "node lts", { limit: 25 })).toEqual([
      "brave",
      "search",
      "node lts",
      "--limit",
      "18",
      "--format",
      "json",
    ]);
  });

  it("adds the DuckDuckGo time filter only for live freshness", () => {
    const live = buildOpenCliSearchArgs("duckduckgo", "news", {
      limit: 5,
      duckDuckGoTimeFilter: "w",
    });
    const cached = buildOpenCliSearchArgs("duckduckgo", "news", { limit: 5 });

    expect(live).toContain("--time");
    expect(live[live.indexOf("--time") + 1]).toBe("w");
    expect(cached).not.toContain("--time");
  });
});

describe("parseOpenCliSearchResults", () => {
  it("parses the 2.x envelope and keeps only HTTP results", () => {
    const json = JSON.stringify({
      ok: true,
      data: [
        {
          title: "Docs",
          url: "https://example.com/docs",
          snippet: "good",
        },
        { title: "No URL", url: "", snippet: "skip" },
        { title: "JS URL", url: "javascript:alert(1)", snippet: "skip" },
        { title: "", url: "https://example.com/untitled", snippet: 42 },
        { title: "Dup", url: "https://example.com/docs", snippet: "dup" },
      ],
    });

    expect(parseOpenCliSearchResults(json, "google")).toEqual([
      {
        adapter: "google",
        title: "Docs",
        url: "https://example.com/docs",
        snippet: "good",
      },
      {
        adapter: "google",
        title: "https://example.com/untitled",
        url: "https://example.com/untitled",
        snippet: "",
      },
    ]);
  });

  it("accepts a bare array from opencli 1.x", () => {
    const json = JSON.stringify([
      { title: "A", url: "http://example.com/a", snippet: "a" },
    ]);

    expect(parseOpenCliSearchResults(json, "brave")).toEqual([
      {
        adapter: "brave",
        title: "A",
        url: "http://example.com/a",
        snippet: "a",
      },
    ]);
  });
});

describe("OpenCLI read helpers", () => {
  it("builds a stdout markdown read command", () => {
    expect(buildOpenCliReadArgs("https://example.com/a")).toEqual([
      "web",
      "read",
      "--url",
      "https://example.com/a",
      "--stdout",
      "true",
      "--download-images",
      "false",
      "--wait",
      "1",
    ]);
  });

  it("strips trailing CLI update notices and preserves markdown", () => {
    const stdout = [
      "# Title",
      "",
      "Body line.",
      "",
      "  Update available: v2.0.3 → v2.2.0",
      "  Run: npm install -g @jackwener/opencli",
      "",
    ].join("\n");

    expect(stripOpenCliNotices(stdout)).toBe("# Title\n\nBody line.");
  });

  it("returns markdown content from the injected runner", async () => {
    const runner = vi.fn(async () => ({
      code: 0,
      stdout: "# Page\n\nContent\n\nUpdate available: v2\n",
      stderr: "",
    }));

    const content = await readPageWithOpenCli({
      url: "https://example.com",
      cwd: process.cwd(),
      runner,
    });

    expect(content).toBe("# Page\n\nContent");
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({
        args: buildOpenCliReadArgs("https://example.com"),
      }),
    );
  });

  it("rejects empty read output and non-zero exits", async () => {
    await expect(
      readPageWithOpenCli({
        url: "https://example.com",
        cwd: process.cwd(),
        runner: async () => ({ code: 0, stdout: "  \n", stderr: "" }),
      }),
    ).rejects.toThrow(/no content/);

    await expect(
      readPageWithOpenCli({
        url: "https://example.com",
        cwd: process.cwd(),
        runner: async () => ({
          code: 1,
          stdout: "",
          stderr: "browser bridge offline",
        }),
      }),
    ).rejects.toThrow(/browser bridge offline/);
  });
});
