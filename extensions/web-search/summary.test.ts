import { describe, expect, it, vi } from "vitest";
import {
  buildSummaryPrompt,
  ensureCitationMarker,
  SUMMARY_SYSTEM_PROMPT,
  summarizeSources,
  truncateSummaryText,
} from "./summary.js";

const SOURCES = [
  {
    title: "Node.js releases",
    url: "https://nodejs.org/en/about/previous-releases",
    snippet: "LTS schedule",
    content: "Node 24 is the current LTS release.",
  },
  {
    title: "Second source",
    url: "https://example.com/second",
    snippet: "Snippet only",
  },
];

describe("summary prompt", () => {
  it("numbers sources, includes their URLs and content, and asks for inline citations", () => {
    const prompt = buildSummaryPrompt({
      query: "latest node lts",
      mode: "fast",
      freshness: "live",
      sources: SOURCES,
      maxCharsPerPage: 1000,
      maxTotalChars: 4000,
    });

    expect(prompt).toContain("User query: latest node lts");
    expect(prompt).toContain("[1] Node.js releases");
    expect(prompt).toContain(
      "URL: https://nodejs.org/en/about/previous-releases",
    );
    expect(prompt).toContain("Node 24 is the current LTS release.");
    expect(prompt).toContain("[2] Second source");
    expect(prompt).toContain("Snippet: Snippet only");
  });

  it("truncates per-page and total content budgets", () => {
    const longSources = [
      {
        title: "Long",
        url: "https://example.com/long",
        snippet: "",
        content: "x".repeat(100),
      },
      {
        title: "Second",
        url: "https://example.com/second",
        snippet: "",
        content: "y".repeat(100),
      },
    ];

    const prompt = buildSummaryPrompt({
      query: "q",
      mode: "fast",
      freshness: "cached",
      sources: longSources,
      maxCharsPerPage: 30,
      maxTotalChars: 120,
    });

    expect(prompt).toContain(`${"x".repeat(29)}…`);
    expect(prompt).toContain(`${"y".repeat(29)}…`);
    expect(truncateSummaryText("  hello  ", 20)).toBe("hello");
  });
});

describe("ensureCitationMarker", () => {
  it("keeps existing inline citations", () => {
    expect(ensureCitationMarker("Node 24 is LTS [1].", 2)).toBe(
      "Node 24 is LTS [1].",
    );
  });

  it("adds a consulted-sources marker when the model omitted citations", () => {
    expect(ensureCitationMarker("Node 24 is LTS.", 2)).toBe(
      "Node 24 is LTS.\n\nSources consulted: [1] [2]",
    );
  });

  it("leaves empty responses or zero sources unchanged", () => {
    expect(ensureCitationMarker("", 2)).toBe("");
    expect(ensureCitationMarker("answer", 0)).toBe("answer");
  });
});

describe("summarizeSources", () => {
  it("passes the system prompt, source prompt, and token budget to the completion runner", async () => {
    const completeSummary = vi.fn(
      async (_request: {
        systemPrompt: string;
        userPrompt: string;
        maxTokens: number;
      }) => "Node 24 is the current LTS.",
    );

    const summary = await summarizeSources({
      completeSummary,
      query: "latest node lts",
      mode: "deep",
      freshness: "live",
      sources: SOURCES,
      maxCharsPerPage: 1000,
      maxTotalChars: 4000,
      maxTokens: 2000,
    });

    expect(summary).toBe(
      "Node 24 is the current LTS.\n\nSources consulted: [1] [2]",
    );
    expect(completeSummary).toHaveBeenCalledTimes(1);
    const request = completeSummary.mock.calls[0]?.[0] as {
      systemPrompt: string;
      userPrompt: string;
      maxTokens: number;
    };
    expect(request.systemPrompt).toBe(SUMMARY_SYSTEM_PROMPT);
    expect(request.userPrompt).toContain("[1] Node.js releases");
    expect(request.userPrompt).toContain("Node 24 is the current LTS release.");
    expect(request.maxTokens).toBe(2000);
  });

  it("rejects empty summaries from the provider", async () => {
    await expect(
      summarizeSources({
        completeSummary: async () => "   ",
        query: "q",
        mode: "fast",
        freshness: "cached",
        sources: SOURCES,
        maxCharsPerPage: 1000,
        maxTotalChars: 4000,
        maxTokens: 1200,
      }),
    ).rejects.toThrow(/empty summary/);
  });
});
