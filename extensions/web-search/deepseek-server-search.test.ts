import { describe, expect, it, vi } from "vitest";
import {
  applyDeepSeekStreamEvent,
  buildSearchRequestBody,
  collectSources,
  createDeepSeekStreamState,
  type DeepSeekStreamState,
  runDeepSeekWebSearch,
  toWebSearchSources,
} from "./deepseek-server-search.js";

const applyAll = (
  payloads: string[],
  initial: DeepSeekStreamState = createDeepSeekStreamState(),
): DeepSeekStreamState =>
  payloads.reduce(
    (state, payload) => applyDeepSeekStreamEvent(state, payload),
    initial,
  );

const searchBlock = (entries: Array<Record<string, unknown>>) =>
  JSON.stringify({
    type: "content_block_start",
    content_block: { type: "web_search_tool_result", content: entries },
  });

const SSE = [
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

describe("applyDeepSeekStreamEvent", () => {
  it("collects model, tokens, answer text, and sources from one stream", () => {
    const state = applyAll([
      JSON.stringify({
        type: "message_start",
        message: {
          model: "deepseek-v4-flash",
          usage: { input_tokens: 12 },
        },
      }),
      searchBlock([
        {
          type: "web_search_result",
          title: "Node.js releases",
          url: "https://nodejs.org/en/about/previous-releases",
          page_age: "2 days",
        },
      ]),
      JSON.stringify({
        type: "content_block_delta",
        delta: { type: "text_delta", text: "Node 24 " },
      }),
      JSON.stringify({
        type: "content_block_delta",
        delta: { type: "text_delta", text: "is the current LTS." },
      }),
      JSON.stringify({ type: "message_delta", usage: { output_tokens: 30 } }),
    ]);

    expect(state.model).toBe("deepseek-v4-flash");
    expect(state.inputTokens).toBe(12);
    expect(state.outputTokens).toBe(30);
    expect(state.answerParts).toEqual(["Node 24 is the current LTS."]);
    expect(state.sources).toEqual([
      {
        title: "Node.js releases",
        url: "https://nodejs.org/en/about/previous-releases",
        pageAge: "2 days",
      },
    ]);
  });

  it("skips malformed events and the DONE marker without losing prior state", () => {
    const start = applyDeepSeekStreamEvent(
      createDeepSeekStreamState(),
      JSON.stringify({
        type: "content_block_delta",
        delta: { type: "text_delta", text: "first" },
      }),
    );

    const afterGarbage = applyDeepSeekStreamEvent(start, "{not json");
    const afterDone = applyDeepSeekStreamEvent(afterGarbage, "[DONE]");

    expect(afterDone.answerParts).toEqual(["first"]);
  });

  it("starts a new answer part only when no part exists yet", () => {
    const state = applyAll([
      JSON.stringify({
        type: "content_block_delta",
        delta: { type: "text_delta", text: "a" },
      }),
      JSON.stringify({
        type: "content_block_delta",
        delta: { type: "text_delta", text: "b" },
      }),
    ]);

    expect(state.answerParts).toEqual(["ab"]);
  });
});

describe("collectSources", () => {
  it("ignores blocks that are not web search results", () => {
    expect(collectSources({ type: "text", text: "hi" })).toEqual([]);
    expect(collectSources(null)).toEqual([]);
  });

  it("keeps only well-shaped entries and defaults the title", () => {
    expect(
      collectSources({
        type: "web_search_tool_result",
        content: [
          { type: "web_search_result", url: "https://a.example" },
          { type: "other", url: "https://b.example" },
        ],
      }),
    ).toEqual([{ title: "Untitled", url: "https://a.example", pageAge: null }]);
  });
});

describe("toWebSearchSources", () => {
  it("drops empty urls, caps the list, and keeps titles usable", () => {
    const sources = toWebSearchSources(
      [
        { title: "  ", url: "https://a.example" },
        { title: "Two", url: "https://b.example" },
        { title: "No url", url: "" },
        { title: "Three", url: "https://c.example" },
      ],
      2,
    );

    expect(sources).toEqual([
      { title: "https://a.example", url: "https://a.example", snippet: "" },
      { title: "Two", url: "https://b.example", snippet: "" },
    ]);
  });
});

describe("buildSearchRequestBody", () => {
  it("passes domain filters into the server tool", () => {
    const body = buildSearchRequestBody({
      query: "node lts",
      allowed_domains: ["nodejs.org"],
    });
    const tools = body.tools as Array<Record<string, unknown>>;

    expect(body.messages).toEqual([{ role: "user", content: "node lts" }]);
    expect(tools[0]?.allowed_domains).toEqual(["nodejs.org"]);
    expect(tools[0]?.blocked_domains).toBeUndefined();
  });
});

describe("runDeepSeekWebSearch", () => {
  it("streams server-side search results from the Anthropic endpoint", async () => {
    const fetchImpl = vi.fn(async () =>
      Promise.resolve(
        new Response(SSE, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    );

    const result = await runDeepSeekWebSearch({
      apiKey: "test-key",
      params: { query: "latest node lts" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.answerParts).toEqual(["Node 24 is the current LTS."]);
    expect(result.sources).toHaveLength(1);
    expect(result.tokens).toBe(18);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(init.method).toBe("POST");
    expect(String(init.body)).toContain('"stream":true');
    expect(String(init.body)).toContain("web_search_20260209");
  });

  it("surfaces API error details", async () => {
    const fetchImpl = vi.fn(async () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ error: { message: "Insufficient Balance" } }),
          { status: 402, statusText: "Payment Required" },
        ),
      ),
    );

    await expect(
      runDeepSeekWebSearch({
        apiKey: "test-key",
        params: { query: "q" },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/DeepSeek API 402: Insufficient Balance/);
  });
});
