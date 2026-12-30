import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WEB_SEARCH_SETTINGS } from "./settings.js";
import type { DefuddleParseResult, WebSearchSettings } from "./types.js";
import { executeWebSearch, resolveOpenCliPolicy } from "./web-search.js";

function settingsWith(
  overrides: Partial<WebSearchSettings> = {},
): WebSearchSettings {
  return { ...DEFAULT_WEB_SEARCH_SETTINGS, ...overrides };
}

function searchRows(
  entries: Array<{ title: string; url: string; snippet?: string }>,
): string {
  return JSON.stringify({
    ok: true,
    data: entries.map((entry) => ({
      title: entry.title,
      url: entry.url,
      snippet: entry.snippet ?? `${entry.title} snippet`,
    })),
  });
}

function defuddleResult(
  url: string,
  content = "Page content",
): DefuddleParseResult {
  return {
    url,
    title: `Title for ${url}`,
    description: `${content} description`,
    domain: new URL(url).hostname,
    author: "",
    published: "",
    wordCount: 50,
    content,
  };
}

function summaryResponse(text = "Grounded answer [1]."): Response {
  return new Response(JSON.stringify({ content: [{ type: "text", text }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const DEEPSEEK_SSE = [
  'data: {"type":"message_start","message":{"model":"deepseek-v4-flash","usage":{"input_tokens":11}}}',
  "",
  'data: {"type":"content_block_start","content_block":{"type":"web_search_tool_result","content":[{"type":"web_search_result","title":"Node.js releases","url":"https://nodejs.org/en/about/previous-releases","page_age":"3 days"}]}}',
  "",
  'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Node 24 is the current LTS."}}',
  "",
  'data: {"type":"message_delta","usage":{"output_tokens":7}}',
  "",
  "data: [DONE]",
  "",
].join("\n");

function serverSearchResponse(): Response {
  return new Response(DEEPSEEK_SSE, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const baseOptions = () => ({
  cwd: process.cwd(),
  settings: settingsWith(),
  resolveDeepSeekApiKeys: async () => [
    { apiKey: "test-key", source: "model_registry" as const },
  ],
  completeSummary: async () => "Grounded answer [1].",
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveOpenCliPolicy", () => {
  it("maps fast and deep modes to explicit search and page budgets", () => {
    const fast = resolveOpenCliPolicy("fast", "cached");
    const deep = resolveOpenCliPolicy("deep", "cached");

    expect(fast.adapters).toEqual(["google", "duckduckgo", "brave"]);
    expect(fast.searchLimit).toBe(5);
    expect(fast.maxPagesToRead).toBe(2);
    expect(fast.duckDuckGoTimeFilter).toBeUndefined();

    expect(deep.searchLimit).toBe(8);
    expect(deep.maxPagesToRead).toBe(4);
    expect(deep.maxCharsPerPage).toBeGreaterThan(fast.maxCharsPerPage);
    expect(deep.summaryMaxTokens).toBeGreaterThan(fast.summaryMaxTokens);
  });

  it("maps live freshness to the DuckDuckGo weekly time filter", () => {
    expect(resolveOpenCliPolicy("fast", "live").duckDuckGoTimeFilter).toBe("w");
    expect(resolveOpenCliPolicy("deep", "live").duckDuckGoTimeFilter).toBe("w");
  });
});

describe("executeWebSearch default auto provider", () => {
  it("searches with OpenCLI, fetches pages, and summarizes with the built-in provider", async () => {
    const opencliRunner = vi.fn(async ({ args }: { args: string[] }) => {
      if (args[0] === "google") {
        return {
          code: 0,
          stdout: searchRows([
            {
              title: "Node.js releases",
              url: "https://nodejs.org/en/about/previous-releases",
            },
            { title: "endoflife", url: "https://endoflife.date/nodejs" },
          ]),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: "unexpected adapter" };
    });
    const defuddleRunner = vi.fn(async ({ url }: { url: string }) =>
      defuddleResult(url, `Content for ${url}`),
    );
    const completeSummary = vi.fn(
      async (_request: { userPrompt: string }) => "Grounded answer [1].",
    );
    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);

    const result = await executeWebSearch(
      { query: "latest node lts", mode: "fast" },
      {
        ...baseOptions(),
        completeSummary,
        opencliRunner,
        defuddleRunner,
      },
    );

    expect(result.details.failure).toBeUndefined();
    expect(result.details.summary).toBe("Grounded answer [1].");
    expect(result.details.sourceCount).toBe(2);
    expect(result.details.sources.map((source) => source.url)).toEqual([
      "https://nodejs.org/en/about/previous-releases",
      "https://endoflife.date/nodejs",
    ]);
    expect(result.details.opencli).toEqual(
      expect.objectContaining({
        adapter: "google",
        attemptedAdapters: ["google"],
        pagesAttempted: 2,
        pagesFetched: 2,
        summaryProvider: "builtin",
      }),
    );
    expect(defuddleRunner).toHaveBeenCalledTimes(2);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(completeSummary).toHaveBeenCalledTimes(1);
    const summaryRequest = completeSummary.mock.calls[0]?.[0] as {
      userPrompt: string;
    };
    expect(summaryRequest.userPrompt).toContain(
      "Content for https://nodejs.org/en/about/previous-releases",
    );
  });

  it("falls back from Google to DuckDuckGo when an adapter fails", async () => {
    const opencliRunner = vi.fn(async ({ args }: { args: string[] }) => {
      if (args[0] === "google") {
        return { code: 1, stdout: "", stderr: "captcha challenge" };
      }
      if (args[0] === "duckduckgo") {
        return {
          code: 0,
          stdout: searchRows([
            { title: "DDG result", url: "https://example.com/ddg" },
          ]),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: "should not reach brave" };
    });
    const defuddleRunner = vi.fn(async ({ url }: { url: string }) =>
      defuddleResult(url),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => summaryResponse("DDG answer [1].")),
    );

    const result = await executeWebSearch(
      { query: "node lts", mode: "fast" },
      { ...baseOptions(), opencliRunner, defuddleRunner },
    );

    expect(opencliRunner).toHaveBeenCalledTimes(2);
    expect(
      opencliRunner.mock.calls.map(
        (call) => (call[0] as { args: string[] }).args[0],
      ),
    ).toEqual(["google", "duckduckgo"]);
    expect(result.details.opencli?.adapter).toBe("duckduckgo");
    expect(result.details.opencli?.attemptedAdapters).toEqual([
      "google",
      "duckduckgo",
    ]);
    expect(result.details.searchCount).toBe(2);
    expect(result.details.statusEvents.join("\n")).toContain(
      "captcha challenge",
    );
  });

  it("passes the live time filter to DuckDuckGo", async () => {
    const opencliRunner = vi.fn(async ({ args }: { args: string[] }) => {
      if (args[0] === "google") {
        return { code: 1, stdout: "", stderr: "blocked" };
      }
      return {
        code: 0,
        stdout: searchRows([
          { title: "News", url: "https://example.com/news" },
        ]),
        stderr: "",
      };
    });
    const defuddleRunner = vi.fn(async ({ url }: { url: string }) =>
      defuddleResult(url),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => summaryResponse("Fresh answer [1].")),
    );
    const statuses: string[] = [];

    const result = await executeWebSearch(
      { query: "latest node release", mode: "fast", freshness: "live" },
      {
        ...baseOptions(),
        opencliRunner,
        defuddleRunner,
        onUpdate: (update) => {
          const details = update.details as { statusText?: string } | undefined;
          if (details?.statusText) statuses.push(details.statusText);
        },
      },
    );

    const ddgCall = opencliRunner.mock.calls[1]?.[0] as
      | { args: string[] }
      | undefined;
    expect(ddgCall).toBeDefined();
    const ddgArgs = ddgCall?.args ?? [];
    expect(ddgArgs).toContain("--time");
    expect(ddgArgs[ddgArgs.indexOf("--time") + 1]).toBe("w");
    expect(result.details.opencli?.freshnessTimeFilter).toBe("w");
    expect(statuses.join("\n")).toContain("Searching duckduckgo");
  });

  it("uses opencli web read for a page when Defuddle fails", async () => {
    const opencliRunner = vi.fn(async ({ args }: { args: string[] }) => {
      if (args[0] === "google") {
        return {
          code: 0,
          stdout: searchRows([
            { title: "Rendered page", url: "https://example.com/rendered" },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "web" && args[1] === "read") {
        return {
          code: 0,
          stdout: "# Rendered page\n\nOPENCLI PAGE CONTENT\n",
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: "unexpected command" };
    });
    const defuddleRunner = vi.fn(async () => {
      throw new Error("Defuddle failed to fetch");
    });
    const completeSummary = vi.fn(
      async (_request: { userPrompt: string }) => "Rendered answer [1].",
    );
    const result = await executeWebSearch(
      { query: "rendered docs", mode: "fast" },
      {
        ...baseOptions(),
        completeSummary,
        opencliRunner,
        defuddleRunner,
      },
    );

    expect(result.details.opencli?.pagesFetched).toBe(1);
    expect(result.details.sources[0]?.title).toBe("Rendered page");
    const summaryRequest = completeSummary.mock.calls[0]?.[0] as {
      userPrompt: string;
    };
    expect(summaryRequest.userPrompt).toContain("OPENCLI PAGE CONTENT");
  });

  it("keeps the result when a page fetch fails by summarizing search snippets", async () => {
    const opencliRunner = vi.fn(async (_options: { args: string[] }) => ({
      code: 0,
      stdout: searchRows([
        { title: "Snippet source", url: "https://example.com/snippet" },
      ]),
      stderr: "",
    }));
    const defuddleRunner = vi.fn(async () => {
      throw new Error("page blocked");
    });
    const opencliRunnerWithRead = vi.fn(
      async ({ args }: { args: string[] }) => {
        if (args[0] === "web" && args[1] === "read") {
          return { code: 1, stdout: "", stderr: "read blocked" };
        }
        return opencliRunner({ args });
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => summaryResponse("Snippet answer [1].")),
    );

    const result = await executeWebSearch(
      { query: "snippet docs", mode: "fast" },
      {
        ...baseOptions(),
        opencliRunner: opencliRunnerWithRead,
        defuddleRunner,
      },
    );

    expect(result.details.sourceCount).toBe(1);
    expect(result.details.opencli?.pagesFetched).toBe(0);
    expect(result.details.sources[0]?.snippet).toContain(
      "Snippet source snippet",
    );
  });

  it("falls back to built-in DeepSeek server-side search when every OpenCLI adapter fails", async () => {
    const opencliRunner = vi.fn(async () => ({
      code: 1,
      stdout: "",
      stderr: "browser bridge unreachable",
    }));
    const defuddleRunner = vi.fn(async ({ url }: { url: string }) =>
      defuddleResult(url),
    );
    const fetchStub = vi.fn(async () => serverSearchResponse());
    vi.stubGlobal("fetch", fetchStub);

    const result = await executeWebSearch(
      { query: "node lts", mode: "fast" },
      { ...baseOptions(), opencliRunner, defuddleRunner },
    );

    expect(opencliRunner).toHaveBeenCalledTimes(3);
    expect(defuddleRunner).not.toHaveBeenCalled();
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(result.details.failure).toBeUndefined();
    expect(result.details.deepseekFallback).toEqual({
      provider: "deepseek",
      reason: expect.stringContaining("failed on all adapters"),
      sourceCount: 1,
    });
    expect(result.details.summary).toBe("Node 24 is the current LTS.");
    expect(result.details.sources).toEqual([
      {
        title: "Node.js releases",
        url: "https://nodejs.org/en/about/previous-releases",
        snippet: "",
      },
    ]);
    expect(result.content[0]?.text).toContain(
      "This result comes from the deepseek fallback",
    );
  });

  it("returns a soft failure when OpenCLI fails and DeepSeek has no API key", async () => {
    const opencliRunner = vi.fn(async () => ({
      code: 1,
      stdout: "",
      stderr: "browser bridge unreachable",
    }));

    const result = await executeWebSearch(
      { query: "node lts", mode: "fast" },
      {
        ...baseOptions(),
        resolveDeepSeekApiKeys: async () => [],
        opencliRunner,
      },
    );

    expect(result.details.failure?.kind).toBe("search_unavailable");
    expect(result.details.deepseekFallback?.error).toContain(
      "No DeepSeek API key found",
    );
    expect(result.content[0]?.text).toContain(
      "Failure kind: search_unavailable",
    );
    expect(result.content[0]?.text).toContain(
      "Fallback (deepseek) failed: No DeepSeek API key found",
    );
  });

  it("reports a failed fallback alongside the OpenCLI failure", async () => {
    const opencliRunner = vi.fn(async () => ({
      code: 1,
      stdout: "",
      stderr: "browser bridge unreachable",
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: { message: "Insufficient Balance" },
            }),
            { status: 402, statusText: "Payment Required" },
          ),
        ),
      ),
    );

    const result = await executeWebSearch(
      { query: "node lts", mode: "fast" },
      { ...baseOptions(), opencliRunner },
    );

    expect(result.details.deepseekFallback?.error).toBe(
      "DeepSeek API 402: Insufficient Balance",
    );
    expect(result.content[0]?.text).toContain(
      "Fallback (deepseek) failed: DeepSeek API 402: Insufficient Balance",
    );
  });

  it("returns raw OpenCLI sources when the built-in summary fails", async () => {
    const opencliRunner = vi.fn(async ({ args }: { args: string[] }) => {
      if (args[0] === "web" && args[1] === "read") {
        return {
          code: 0,
          stdout: "# Page title\n\nEXTRACTED PAGE BODY",
          stderr: "",
        };
      }
      return {
        code: 0,
        stdout: searchRows([
          { title: "Node.js releases", url: "https://nodejs.org/en" },
          { title: "endoflife", url: "https://endoflife.date/nodejs" },
        ]),
        stderr: "",
      };
    });
    const defuddleRunner = vi.fn(async () => {
      throw new Error("Defuddle failed");
    });
    const completeSummary = vi.fn(async () => {
      throw new Error(
        "Built-in summary provider API 401: Authentication Fails",
      );
    });

    const result = await executeWebSearch(
      { query: "node lts", mode: "fast" },
      {
        ...baseOptions(),
        completeSummary,
        opencliRunner,
        defuddleRunner,
      },
    );

    expect(completeSummary).toHaveBeenCalledTimes(1);
    expect(result.details.failure?.kind).toBe("auth");
    expect(result.details.failure?.message).toContain(
      "Built-in summary provider API 401",
    );
    expect(result.details.sourceCount).toBe(2);
    expect(result.details.opencli?.summaryProvider).toBe("none");
    expect(result.details.sources[0]?.snippet).toContain("EXTRACTED PAGE BODY");
    expect(result.content[0]?.text).toContain("Summary unavailable");
    expect(result.content[0]?.text).toContain("https://nodejs.org/en");
  });

  it("degrades to raw OpenCLI sources when the built-in summary provider is unavailable", async () => {
    const opencliRunner = vi.fn(async () => ({
      code: 0,
      stdout: searchRows([
        { title: "Snippet source", url: "https://example.com/snippet" },
      ]),
      stderr: "",
    }));
    const defuddleRunner = vi.fn(async () => {
      throw new Error("page blocked");
    });

    const result = await executeWebSearch(
      { query: "node lts", mode: "fast" },
      {
        ...baseOptions(),
        completeSummary: async () => {
          throw new Error(
            "No active Pi model available for web search summary.",
          );
        },
        opencliRunner,
        defuddleRunner,
      },
    );

    expect(result.details.failure?.kind).toBe("auth");
    expect(result.details.sourceCount).toBe(1);
    expect(result.details.sources[0]?.url).toBe("https://example.com/snippet");
    expect(result.details.opencli?.summaryProvider).toBe("none");
    expect(result.content[0]?.text).toContain("Snippet source snippet");
  });

  it("uses the built-in summary provider and skips server-side search when OpenCLI succeeds", async () => {
    const opencliRunner = vi.fn(async () => ({
      code: 0,
      stdout: searchRows([
        { title: "Result", url: "https://example.com/result" },
      ]),
      stderr: "",
    }));
    const defuddleRunner = vi.fn(async ({ url }: { url: string }) =>
      defuddleResult(url),
    );
    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);

    const result = await executeWebSearch(
      { query: "node lts", mode: "fast" },
      { ...baseOptions(), opencliRunner, defuddleRunner },
    );

    expect(fetchStub).not.toHaveBeenCalled();
    expect(result.details.summary).toBe("Grounded answer [1].");
    expect(result.details.opencli?.summaryProvider).toBe("builtin");
  });
});

describe("executeWebSearch direct URL queries", () => {
  it("extracts a single URL with Defuddle without OpenCLI search or DeepSeek", async () => {
    const opencliRunner = vi.fn(async () => {
      throw new Error("OpenCLI should not be called");
    });
    const defuddleRunner = vi.fn(async ({ url }: { url: string }) =>
      defuddleResult(url, "Direct article content"),
    );
    const fetchStub = vi.fn(async () => summaryResponse());
    vi.stubGlobal("fetch", fetchStub);

    const result = await executeWebSearch(
      { query: "https://example.com/article" },
      { ...baseOptions(), opencliRunner, defuddleRunner },
    );

    expect(opencliRunner).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
    expect(defuddleRunner).toHaveBeenCalledTimes(1);
    expect(result.details.defuddle?.directUrlQuery).toBe(true);
    expect(result.details.sources).toEqual([
      expect.objectContaining({
        url: "https://example.com/article",
        snippet: expect.stringContaining("Direct article content"),
      }),
    ]);
  });

  it("falls back to opencli web read when Defuddle fails for a direct URL", async () => {
    const opencliRunner = vi.fn(async ({ args }: { args: string[] }) => {
      expect(args.slice(0, 2)).toEqual(["web", "read"]);
      return {
        code: 0,
        stdout: "# Direct Page\n\nDirect page body",
        stderr: "",
      };
    });
    const defuddleRunner = vi.fn(async () => {
      throw new Error("Defuddle unavailable");
    });

    const result = await executeWebSearch(
      { query: "https://example.com/direct" },
      { ...baseOptions(), opencliRunner, defuddleRunner },
    );

    expect(result.details.opencli?.adapter).toBe("web read");
    expect(result.details.sources[0]?.title).toBe("Direct Page");
    expect(result.content[0]?.text).toContain("Direct page body");
  });
});

describe("executeWebSearch provider selection", () => {
  it("uses built-in DeepSeek server-side search when provider=deepseek", async () => {
    const opencliRunner = vi.fn(async () => {
      throw new Error("OpenCLI should not be called");
    });
    const fetchStub = vi.fn(async () => serverSearchResponse());
    vi.stubGlobal("fetch", fetchStub);

    const result = await executeWebSearch(
      { query: "node lts", mode: "fast" },
      {
        ...baseOptions(),
        settings: settingsWith({ provider: "deepseek" }),
        opencliRunner,
      },
    );

    expect(opencliRunner).not.toHaveBeenCalled();
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(result.details.deepseekFallback?.reason).toBe("selected provider");
    expect(result.details.summary).toBe("Node 24 is the current LTS.");
    expect(result.content[0]?.text).toContain(
      "This result comes from the deepseek search provider",
    );
  });

  it("reports a missing DeepSeek API key when provider=deepseek", async () => {
    const result = await executeWebSearch(
      { query: "node lts", mode: "fast" },
      {
        ...baseOptions(),
        settings: settingsWith({ provider: "deepseek" }),
        resolveDeepSeekApiKeys: async () => [],
      },
    );

    expect(result.content[0]?.text).toContain("No DeepSeek API key found");
  });

  it("keeps provider=opencli from silently using the DeepSeek fallback", async () => {
    const opencliRunner = vi.fn(async () => ({
      code: 1,
      stdout: "",
      stderr: "browser bridge unreachable",
    }));
    const fetchStub = vi.fn(async () => serverSearchResponse());
    vi.stubGlobal("fetch", fetchStub);

    const result = await executeWebSearch(
      { query: "node lts", mode: "fast" },
      {
        ...baseOptions(),
        settings: settingsWith({ provider: "opencli" }),
        opencliRunner,
      },
    );

    expect(fetchStub).not.toHaveBeenCalled();
    expect(result.details.failure).toBeDefined();
  });
});
