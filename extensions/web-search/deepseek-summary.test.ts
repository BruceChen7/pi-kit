import { describe, expect, it, vi } from "vitest";
import {
  buildSummaryPrompt,
  buildSummaryRequestBody,
  ensureCitationMarker,
  parseSummaryResponse,
  summarizeWithDeepSeek,
  truncateSummaryText,
} from "./deepseek-summary.js";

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

describe("DeepSeek summary prompt", () => {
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

  it("maps mode to request max_tokens and uses the citation system prompt", () => {
    const body = buildSummaryRequestBody({
      query: "q",
      mode: "deep",
      freshness: "cached",
      sources: SOURCES,
      maxCharsPerPage: 1000,
      maxTotalChars: 4000,
      maxTokens: 2000,
    });

    expect(body.max_tokens).toBe(2000);
    expect(String(body.system)).toContain("bracketed numbers");
    expect(body.messages).toEqual([
      {
        role: "user",
        content: expect.stringContaining("[1] Node.js releases"),
      },
    ]);
  });
});

describe("parseSummaryResponse", () => {
  it("joins text content blocks", () => {
    expect(
      parseSummaryResponse({
        content: [
          { type: "text", text: "First [1]." },
          { type: "tool", text: "ignore" },
          { type: "text", text: "Second [2]." },
        ],
      }),
    ).toBe("First [1].\nSecond [2].");
  });

  it("rejects malformed or empty responses", () => {
    expect(() => parseSummaryResponse(null)).toThrow(/JSON object/);
    expect(() => parseSummaryResponse({ content: [] })).toThrow(/empty/);
    expect(() => parseSummaryResponse({ error: { message: "bad" } })).toThrow(
      /bad/,
    );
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

describe("summarizeWithDeepSeek", () => {
  it("posts an Anthropic-compatible request and returns cited text", async () => {
    const fetchImpl = vi.fn(async () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            content: [
              { type: "text", text: "Node 24 is the current LTS [1]." },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const summary = await summarizeWithDeepSeek({
      apiKey: "test-key",
      query: "latest node lts",
      mode: "fast",
      freshness: "live",
      sources: SOURCES,
      maxCharsPerPage: 1000,
      maxTotalChars: 4000,
      maxTokens: 1200,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(summary).toBe("Node 24 is the current LTS [1].");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual(
      expect.objectContaining({
        "x-api-key": "test-key",
        "anthropic-version": "2023-06-01",
      }),
    );
    expect(String(init.body)).toContain("Node 24 is the current LTS release.");
  });

  it("surfaces DeepSeek API error messages", async () => {
    const fetchImpl = vi.fn(async () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ error: { message: "Insufficient Balance" } }),
          { status: 402, statusText: "Payment Required" },
        ),
      ),
    );

    await expect(
      summarizeWithDeepSeek({
        apiKey: "test-key",
        query: "q",
        mode: "fast",
        freshness: "cached",
        sources: SOURCES,
        maxCharsPerPage: 1000,
        maxTotalChars: 4000,
        maxTokens: 1200,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/DeepSeek summary API 402: Insufficient Balance/);
  });
});
