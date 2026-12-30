import type { AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import {
  type DeepSeekApiKeyResult,
  findDeepSeekApiKeys,
} from "../shared/deepseek-api.ts";
import { OPENCLI_SEARCH_TIMEOUT_MS } from "./constants.js";
import {
  runDeepSeekWebSearch,
  toWebSearchSources,
} from "./deepseek-server-search.js";
import {
  buildDefuddleSnippet,
  buildDefuddleSummary,
  getDirectUrlQuery,
  runDefuddleCommand,
} from "./defuddle.js";
import { type ResolvedWebSearchInput, resolveWebSearchInput } from "./input.js";
import {
  buildOpenCliSearchArgs,
  OPENCLI_SEARCH_ADAPTERS,
  type OpenCliSearchAdapter,
  type OpenCliSearchResult,
  parseOpenCliSearchResults,
  type RunOpenCliCommand,
  readPageWithOpenCli,
  runOpenCliCommand,
} from "./opencli.js";
import { formatWebSearchResult, renderToolResult } from "./result.js";
import { DEFAULT_WEB_SEARCH_SETTINGS } from "./settings.js";
import {
  type SummaryCompletion,
  type SummarySource,
  summarizeSources,
} from "./summary.js";
import type {
  OpenCliProvenance,
  RunDefuddleCommand,
  SearchFallbackProvenance,
  SearchFreshness,
  SearchMode,
  WebSearchDetails,
  WebSearchFailureDetails,
  WebSearchInput,
  WebSearchProgressDetails,
  WebSearchSettings,
  WebSearchSource,
} from "./types.js";

export interface ExecuteWebSearchOptions {
  cwd: string;
  signal?: AbortSignal;
  onUpdate?: AgentToolUpdateCallback<unknown>;
  defuddleRunner?: RunDefuddleCommand;
  settings?: WebSearchSettings;
  opencliRunner?: RunOpenCliCommand;
  resolveDeepSeekApiKeys?: () => Promise<DeepSeekApiKeyResult[]>;
  completeSummary?: SummaryCompletion;
}

export interface OpenCliPolicy {
  adapters: readonly OpenCliSearchAdapter[];
  searchLimit: number;
  maxPagesToRead: number;
  maxCharsPerPage: number;
  maxTotalChars: number;
  summaryMaxTokens: number;
  duckDuckGoTimeFilter?: "w";
}

export interface WebSearchResult {
  content: { type: "text"; text: string }[];
  details: WebSearchDetails;
}

class OpenCliPipelineError extends Error {
  readonly failure: WebSearchFailureDetails;
  readonly progress: WebSearchProgressDetails;

  constructor(
    failure: WebSearchFailureDetails,
    progress: WebSearchProgressDetails,
  ) {
    super(failure.message);
    this.name = "OpenCliPipelineError";
    this.failure = failure;
    this.progress = progress;
  }
}

export function resolveOpenCliPolicy(
  mode: SearchMode,
  freshness: SearchFreshness,
): OpenCliPolicy {
  const deep = mode === "deep";
  return {
    adapters: OPENCLI_SEARCH_ADAPTERS,
    searchLimit: deep ? 8 : 5,
    maxPagesToRead: deep ? 4 : 2,
    maxCharsPerPage: deep ? 10_000 : 6_000,
    maxTotalChars: deep ? 30_000 : 12_000,
    summaryMaxTokens: deep ? 2_000 : 1_200,
    ...(freshness === "live" ? { duckDuckGoTimeFilter: "w" as const } : {}),
  };
}

const readErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isCancellationError = (error: unknown, signal?: AbortSignal): boolean => {
  if (signal?.aborted) return true;
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return error.name === "AbortError";
  }
  return (
    error instanceof Error &&
    (error.name === "AbortError" ||
      /\bcancel(?:led|ed)?\b|\babort(?:ed)?\b/i.test(error.message))
  );
};

export function classifyOpenCliFailure(
  message: string,
): WebSearchFailureDetails {
  if (
    /could not find `opencli`|failed to start opencli|\benoent\b/i.test(message)
  ) {
    return {
      kind: "missing_cli",
      message,
      recoverable: false,
    };
  }
  if (/timed out|timeout/i.test(message)) {
    return { kind: "timeout", message, recoverable: true };
  }
  if (/rate limit|too many requests|\b429\b/i.test(message)) {
    return { kind: "rate_limit", message, recoverable: true };
  }
  if (
    /no deepseek api key|api key|credential|no active pi model|authentication|unauthorized|forbidden|\b401\b|\b403\b/i.test(
      message,
    )
  ) {
    return { kind: "auth", message, recoverable: false };
  }
  if (/no results|failed on all adapters|search unavailable/i.test(message)) {
    return { kind: "search_unavailable", message, recoverable: true };
  }
  return { kind: "transport", message, recoverable: true };
}

function createProgress(
  input: ResolvedWebSearchInput,
): WebSearchProgressDetails {
  return {
    query: input.query,
    mode: input.mode,
    freshness: input.freshness,
    searchCount: 0,
    searchQueries: [],
    pageActions: [],
    statusEvents: [],
  };
}

function cloneProgress(
  progress: WebSearchProgressDetails,
): WebSearchProgressDetails {
  return {
    query: progress.query,
    mode: progress.mode,
    freshness: progress.freshness,
    searchCount: progress.searchCount,
    searchQueries: [...progress.searchQueries],
    pageActions: [...(progress.pageActions ?? [])],
    statusEvents: [...progress.statusEvents],
    ...(progress.latestQuery ? { latestQuery: progress.latestQuery } : {}),
    ...(progress.statusText ? { statusText: progress.statusText } : {}),
  };
}

function emitProgress(
  options: ExecuteWebSearchOptions,
  progress: WebSearchProgressDetails,
  text: string,
): void {
  progress.statusText = text;
  options.onUpdate?.({
    content: [{ type: "text", text }],
    details: cloneProgress(progress),
  });
}

function appendStatusEvent(
  progress: WebSearchProgressDetails,
  message: string,
): void {
  if (progress.statusEvents.at(-1) === message) return;
  progress.statusEvents.push(message);
  if (progress.statusEvents.length > 8) {
    progress.statusEvents.splice(0, progress.statusEvents.length - 8);
  }
}

function appendPageAction(
  progress: WebSearchProgressDetails,
  action: string,
): void {
  const pageActions = progress.pageActions ?? [];
  if (!progress.pageActions) progress.pageActions = pageActions;
  if (pageActions.at(-1) === action) return;
  pageActions.push(action);
  if (pageActions.length > 20) {
    pageActions.splice(0, pageActions.length - 20);
  }
}

function buildPagePreview(content: string, maxLength = 280): string {
  const collapsed = content.replace(/\s+/gu, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`;
}

function extractMarkdownTitle(content: string, fallback: string): string {
  const match = content.match(/^#\s+(.+)$/mu);
  return match?.[1]?.trim() || fallback;
}

const defaultResolveDeepSeekApiKeys = async () =>
  findDeepSeekApiKeys({ env: process.env });

const defaultCompleteSummary: SummaryCompletion = async () => {
  throw new Error("No summary provider configured.");
};

const NO_DEEPSEEK_KEY_MESSAGE =
  "No DeepSeek API key found. Run /login in pi and select DeepSeek, or set DEEPSEEK_API_KEY / ANTHROPIC_AUTH_TOKEN.";

function annotateAuthKeySource(
  failure: WebSearchFailureDetails,
  candidate: DeepSeekApiKeyResult,
): WebSearchFailureDetails {
  if (failure.kind !== "auth") return failure;
  return {
    ...failure,
    message: `${failure.message} (key source: ${candidate.source})`,
  };
}

async function tryDirectUrlExtraction(
  url: string,
  input: ResolvedWebSearchInput,
  options: ExecuteWebSearchOptions,
  settings: WebSearchSettings,
): Promise<WebSearchResult | undefined> {
  const progress = createProgress(input);
  emitProgress(options, progress, `Extracting direct URL content: ${url}`);

  const defuddleRunner = options.defuddleRunner ?? runDefuddleCommand;
  let title = url;
  let snippet = "";
  let summary = "";
  let usedDefuddle = false;

  if (settings.defuddleMode !== "off") {
    try {
      const parsed = await defuddleRunner({
        url,
        cwd: options.cwd,
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: settings.defuddleTimeoutMs,
      });
      usedDefuddle = true;
      title = parsed.title.trim() || url;
      snippet = buildDefuddleSnippet(parsed);
      summary = buildDefuddleSummary([parsed], {
        directUrlQuery: true,
        reason: `Direct URL query: ${url}`,
      });
    } catch (error) {
      if (isCancellationError(error, options.signal)) throw error;
      appendStatusEvent(
        progress,
        `Defuddle failed for ${url}: ${readErrorMessage(error)}`,
      );
    }
  }

  if (!usedDefuddle) {
    try {
      const runner = options.opencliRunner ?? runOpenCliCommand;
      const content = await readPageWithOpenCli({
        url,
        cwd: options.cwd,
        runner,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      title = extractMarkdownTitle(content, url);
      snippet = buildPagePreview(content);
      summary = snippet
        ? `OpenCLI web read extracted clean content directly from ${title}. ${snippet}`
        : `OpenCLI web read extracted clean content directly from ${title}.`;
    } catch (error) {
      if (isCancellationError(error, options.signal)) throw error;
      appendStatusEvent(
        progress,
        `OpenCLI web read failed for ${url}: ${readErrorMessage(error)}`,
      );
      return undefined;
    }
  }

  const sources: WebSearchSource[] = [{ title, url, snippet }];
  const rendered = await renderToolResult(
    formatWebSearchResult({ summary, sources }),
  );
  const details: WebSearchDetails = {
    query: input.query,
    mode: input.mode,
    freshness: input.freshness,
    searchCount: 0,
    searchQueries: [],
    pageActions: [],
    statusEvents: [...progress.statusEvents],
    sourceCount: sources.length,
    summary,
    sources,
    truncated: rendered.truncated,
  };

  if (usedDefuddle) {
    details.defuddle = {
      directUrlQuery: true,
      reason: `Direct URL query: ${url}`,
      urls: [url],
    };
  } else {
    details.opencli = {
      adapter: "web read",
      attemptedAdapters: ["web read"],
      pagesAttempted: 1,
      pagesFetched: 1,
      summaryProvider: "none",
    };
  }

  if (rendered.fullOutputPath) {
    details.fullOutputPath = rendered.fullOutputPath;
  }

  return {
    content: [{ type: "text", text: rendered.text }],
    details,
  };
}

async function buildSourceOnlyResult(
  input: ResolvedWebSearchInput,
  progress: WebSearchProgressDetails,
  summarySources: SummarySource[],
  failure: WebSearchFailureDetails,
  opencli: OpenCliProvenance,
): Promise<WebSearchResult> {
  const sources: WebSearchSource[] = summarySources.map((source) => ({
    title: source.title.trim() || source.url,
    url: source.url,
    snippet:
      buildPagePreview(source.content ?? "", 500) ||
      source.snippet.trim() ||
      source.url,
  }));
  const count = sources.length;
  const summary = `Summary unavailable (${failure.kind}): ${failure.message}. Returning ${count} source${count === 1 ? "" : "s"} from OpenCLI without a synthesized answer.`;
  const rendered = await renderToolResult(
    formatWebSearchResult({ summary, sources }),
  );
  const details: WebSearchDetails = {
    query: input.query,
    mode: input.mode,
    freshness: input.freshness,
    searchCount: progress.searchCount,
    searchQueries: [...progress.searchQueries],
    pageActions: [...(progress.pageActions ?? [])],
    statusEvents: [...progress.statusEvents],
    sourceCount: sources.length,
    summary,
    sources,
    truncated: rendered.truncated,
    failure,
    opencli,
  };
  if (progress.latestQuery) details.latestQuery = progress.latestQuery;
  if (rendered.fullOutputPath) {
    details.fullOutputPath = rendered.fullOutputPath;
  }
  return {
    content: [{ type: "text", text: rendered.text }],
    details,
  };
}

async function runOpenCliPipeline(
  input: ResolvedWebSearchInput,
  options: ExecuteWebSearchOptions,
  settings: WebSearchSettings,
): Promise<WebSearchResult> {
  const progress = createProgress(input);
  const policy = resolveOpenCliPolicy(input.mode, input.freshness);
  const runner = options.opencliRunner ?? runOpenCliCommand;
  const searchLimit = Math.max(policy.searchLimit, input.maxSources);
  const attemptedAdapters: string[] = [];
  const searchErrors: string[] = [];
  let candidates: OpenCliSearchResult[] = [];
  let winningAdapter: OpenCliSearchAdapter | undefined;

  emitProgress(
    options,
    progress,
    `Searching with OpenCLI (${policy.adapters.join(" → ")}) for: ${input.query}`,
  );

  for (const adapter of policy.adapters) {
    attemptedAdapters.push(adapter);
    progress.searchCount += 1;
    progress.latestQuery = input.query;
    if (!progress.searchQueries.includes(input.query)) {
      progress.searchQueries.push(input.query);
    }
    emitProgress(
      options,
      progress,
      `Searching ${adapter} via OpenCLI: ${input.query}`,
    );

    try {
      const result = await runner({
        args: buildOpenCliSearchArgs(adapter, input.query, {
          limit: searchLimit,
          ...(policy.duckDuckGoTimeFilter
            ? { duckDuckGoTimeFilter: policy.duckDuckGoTimeFilter }
            : {}),
        }),
        cwd: options.cwd,
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: OPENCLI_SEARCH_TIMEOUT_MS,
      });
      if (result.code !== 0) {
        const detail = (
          result.stderr ||
          result.stdout ||
          `exit code ${result.code}`
        ).trim();
        throw new Error(`OpenCLI ${adapter} search failed: ${detail}`);
      }

      const parsed = parseOpenCliSearchResults(result.stdout, adapter);
      if (parsed.length === 0) {
        throw new Error(`OpenCLI ${adapter} search returned no results.`);
      }

      candidates = parsed;
      winningAdapter = adapter;
      emitProgress(
        options,
        progress,
        `OpenCLI ${adapter} returned ${parsed.length} result${parsed.length === 1 ? "" : "s"}.`,
      );
      break;
    } catch (error) {
      if (isCancellationError(error, options.signal)) throw error;
      const message = readErrorMessage(error);
      searchErrors.push(`${adapter}: ${message}`);
      appendStatusEvent(progress, `${adapter} search failed: ${message}`);
      emitProgress(
        options,
        progress,
        `${adapter} search failed; trying next OpenCLI adapter. ${message}`,
      );
    }
  }

  if (!winningAdapter || candidates.length === 0) {
    const message = `OpenCLI search failed on all adapters (${searchErrors.join("; ")}).`;
    throw new OpenCliPipelineError(classifyOpenCliFailure(message), progress);
  }

  const selected = candidates.slice(0, input.maxSources);
  const pagesToRead = Math.min(selected.length, policy.maxPagesToRead);
  const summarySources: SummarySource[] = selected.map((source) => ({
    title: source.title,
    url: source.url,
    snippet: source.snippet,
  }));
  const defuddleRunner = options.defuddleRunner ?? runDefuddleCommand;
  let pagesFetched = 0;

  for (let index = 0; index < pagesToRead; index += 1) {
    const source = summarySources[index];
    if (!source) continue;
    appendPageAction(progress, `Read: ${source.url}`);
    emitProgress(
      options,
      progress,
      `Fetching page ${index + 1}/${pagesToRead}: ${source.url}`,
    );

    let content: string | undefined;
    let fetchedTitle: string | undefined;

    if (settings.defuddleMode !== "off") {
      try {
        const parsed = await defuddleRunner({
          url: source.url,
          cwd: options.cwd,
          ...(options.signal ? { signal: options.signal } : {}),
          timeoutMs: settings.defuddleTimeoutMs,
        });
        content = parsed.content.trim();
        fetchedTitle = parsed.title.trim() || source.title;
        if (!source.snippet.trim()) {
          source.snippet = buildDefuddleSnippet(parsed);
        }
      } catch (error) {
        if (isCancellationError(error, options.signal)) throw error;
        appendStatusEvent(
          progress,
          `Defuddle failed for ${source.url}: ${readErrorMessage(error)}`,
        );
      }
    }

    if (!content) {
      try {
        content = await readPageWithOpenCli({
          url: source.url,
          cwd: options.cwd,
          runner,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        fetchedTitle = extractMarkdownTitle(content, source.title);
        if (!source.snippet.trim()) {
          source.snippet = buildPagePreview(content);
        }
      } catch (error) {
        if (isCancellationError(error, options.signal)) throw error;
        appendStatusEvent(
          progress,
          `OpenCLI web read failed for ${source.url}: ${readErrorMessage(error)}`,
        );
      }
    }

    if (content?.trim()) {
      pagesFetched += 1;
      summarySources[index] = {
        ...source,
        title: fetchedTitle || source.title,
        snippet: source.snippet.trim() || source.url,
        content: content.trim(),
      };
      emitProgress(
        options,
        progress,
        `Fetched page ${index + 1}/${pagesToRead}: ${source.url}`,
      );
    } else {
      emitProgress(options, progress, `Using search snippet for ${source.url}`);
    }
  }

  emitProgress(
    options,
    progress,
    `Summarizing ${summarySources.length} source${summarySources.length === 1 ? "" : "s"} with DeepSeek…`,
  );

  const opencli: OpenCliProvenance = {
    adapter: winningAdapter,
    attemptedAdapters: [...attemptedAdapters],
    pagesAttempted: pagesToRead,
    pagesFetched,
    summaryProvider: "builtin",
    ...(policy.duckDuckGoTimeFilter
      ? { freshnessTimeFilter: policy.duckDuckGoTimeFilter }
      : {}),
  };

  let summary: string | undefined;
  let summaryFailure: WebSearchFailureDetails | undefined;
  try {
    summary = await summarizeSources({
      completeSummary: options.completeSummary ?? defaultCompleteSummary,
      query: input.query,
      mode: input.mode,
      freshness: input.freshness,
      sources: summarySources,
      maxCharsPerPage: policy.maxCharsPerPage,
      maxTotalChars: policy.maxTotalChars,
      maxTokens: policy.summaryMaxTokens,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (isCancellationError(error, options.signal)) throw error;
    summaryFailure = classifyOpenCliFailure(readErrorMessage(error));
  }

  if (summary === undefined) {
    return buildSourceOnlyResult(
      input,
      progress,
      summarySources,
      summaryFailure ?? {
        kind: "unknown",
        message: "Built-in summary failed without an error detail.",
        recoverable: true,
      },
      { ...opencli, summaryProvider: "none" },
    );
  }

  const sources: WebSearchSource[] = summarySources.map((source) => ({
    title: source.title.trim() || source.url,
    url: source.url,
    snippet: source.snippet.trim(),
  }));
  const rendered = await renderToolResult(
    formatWebSearchResult({ summary, sources }),
  );
  const details: WebSearchDetails = {
    query: input.query,
    mode: input.mode,
    freshness: input.freshness,
    searchCount: progress.searchCount,
    searchQueries: [...progress.searchQueries],
    pageActions: [...(progress.pageActions ?? [])],
    statusEvents: [...progress.statusEvents],
    sourceCount: sources.length,
    summary,
    sources,
    truncated: rendered.truncated,
    opencli,
  };

  if (progress.latestQuery) details.latestQuery = progress.latestQuery;
  if (rendered.fullOutputPath) {
    details.fullOutputPath = rendered.fullOutputPath;
  }

  return {
    content: [{ type: "text", text: rendered.text }],
    details,
  };
}

type DeepSeekFallbackAttempt =
  | { kind: "served"; result: WebSearchResult }
  | { kind: "failed"; provenance: SearchFallbackProvenance };

async function requestDeepSeekFallback(
  input: ResolvedWebSearchInput,
  options: ExecuteWebSearchOptions,
  failure: WebSearchFailureDetails,
  progress: WebSearchProgressDetails,
  bodyMode: "after-opencli" | "selected",
): Promise<DeepSeekFallbackAttempt> {
  emitProgress(
    options,
    progress,
    bodyMode === "after-opencli"
      ? `Falling back to DeepSeek server-side search for: ${input.query}`
      : `Running DeepSeek server-side search for: ${input.query}`,
  );

  const failed = (error: string): DeepSeekFallbackAttempt => {
    emitProgress(options, progress, `DeepSeek search failed: ${error}`);
    return {
      kind: "failed",
      provenance: {
        provider: "deepseek",
        reason: failure.message,
        sourceCount: 0,
        error,
      },
    };
  };

  let candidates: DeepSeekApiKeyResult[] = [];
  try {
    candidates = await (
      options.resolveDeepSeekApiKeys ?? defaultResolveDeepSeekApiKeys
    )();
  } catch (error) {
    if (isCancellationError(error, options.signal)) throw error;
    return failed(readErrorMessage(error));
  }
  if (candidates.length === 0) {
    return failed(NO_DEEPSEEK_KEY_MESSAGE);
  }

  let result: Awaited<ReturnType<typeof runDeepSeekWebSearch>> | undefined;
  let lastError = "";
  for (const candidate of candidates) {
    try {
      result = await runDeepSeekWebSearch({
        apiKey: candidate.apiKey,
        params: { query: input.query },
        ...(options.signal ? { signal: options.signal } : {}),
        onProgress: (message) => emitProgress(options, progress, message),
      });
      break;
    } catch (error) {
      if (isCancellationError(error, options.signal)) throw error;
      const failureDetail = annotateAuthKeySource(
        classifyOpenCliFailure(readErrorMessage(error)),
        candidate,
      );
      lastError = failureDetail.message;
      if (failureDetail.kind !== "auth") break;
    }
  }
  if (!result) {
    return failed(
      lastError || "DeepSeek web search failed without an error detail.",
    );
  }

  const summary =
    result.answerParts.join("\n\n") || `No results for: ${input.query}`;
  const sources = toWebSearchSources(result.sources, input.maxSources);
  emitProgress(
    options,
    progress,
    bodyMode === "after-opencli"
      ? "Served by the DeepSeek fallback after OpenCLI failed."
      : "Served by the DeepSeek search provider.",
  );

  const body =
    bodyMode === "after-opencli"
      ? [
          `OpenCLI web search failed (${failure.kind}). This result comes from the deepseek fallback.`,
          "",
          formatWebSearchResult({ summary, sources }),
        ].join("\n")
      : [
          "This result comes from the deepseek search provider.",
          "",
          formatWebSearchResult({ summary, sources }),
        ].join("\n");
  const rendered = await renderToolResult(body);
  const details: WebSearchDetails = {
    query: input.query,
    mode: input.mode,
    freshness: input.freshness,
    searchCount: progress.searchCount,
    searchQueries: [...progress.searchQueries],
    pageActions: [...(progress.pageActions ?? [])],
    statusEvents: [...progress.statusEvents],
    sourceCount: sources.length,
    summary,
    sources,
    truncated: rendered.truncated,
    deepseekFallback: {
      provider: "deepseek",
      reason:
        bodyMode === "after-opencli" ? failure.message : "selected provider",
      sourceCount: sources.length,
    },
  };
  if (progress.latestQuery) details.latestQuery = progress.latestQuery;
  if (rendered.fullOutputPath) {
    details.fullOutputPath = rendered.fullOutputPath;
  }

  return {
    kind: "served",
    result: {
      content: [{ type: "text", text: rendered.text }],
      details,
    },
  };
}

async function buildFailureResult(
  input: ResolvedWebSearchInput,
  progress: WebSearchProgressDetails,
  failure: WebSearchFailureDetails,
  fallback?: SearchFallbackProvenance,
): Promise<WebSearchResult> {
  const summary =
    "Web search could not produce a usable result. No verified web summary is available from this run.";
  const lines = [
    summary,
    "",
    `Failure kind: ${failure.kind}`,
    `Reason: ${failure.message}`,
  ];
  if (fallback?.error) {
    lines.push(`Fallback (${fallback.provider}) failed: ${fallback.error}`);
  }
  const rendered = await renderToolResult(lines.join("\n"));
  const details: WebSearchDetails = {
    query: input.query,
    mode: input.mode,
    freshness: input.freshness,
    searchCount: progress.searchCount,
    searchQueries: [...progress.searchQueries],
    pageActions: [...(progress.pageActions ?? [])],
    statusEvents: [...progress.statusEvents],
    sourceCount: 0,
    summary,
    sources: [],
    truncated: rendered.truncated,
    failure,
  };
  if (fallback) details.deepseekFallback = fallback;
  if (progress.latestQuery) details.latestQuery = progress.latestQuery;
  if (rendered.fullOutputPath) {
    details.fullOutputPath = rendered.fullOutputPath;
  }
  return {
    content: [{ type: "text", text: rendered.text }],
    details,
  };
}

async function runDeepSeekProvider(
  input: ResolvedWebSearchInput,
  options: ExecuteWebSearchOptions,
): Promise<WebSearchResult> {
  const progress = createProgress(input);
  emitProgress(
    options,
    progress,
    `Running DeepSeek search for: ${input.query}`,
  );
  const selected: WebSearchFailureDetails = {
    kind: "search_unavailable",
    message: "DeepSeek search provider selected.",
    recoverable: true,
  };
  const attempt = await requestDeepSeekFallback(
    input,
    options,
    selected,
    progress,
    "selected",
  );
  if (attempt.kind === "served") return attempt.result;
  return buildFailureResult(input, progress, selected, attempt.provenance);
}

export async function executeWebSearch(
  input: WebSearchInput,
  options: ExecuteWebSearchOptions,
): Promise<WebSearchResult> {
  const settings = options.settings ?? DEFAULT_WEB_SEARCH_SETTINGS;
  const provider = settings.provider ?? "auto";
  const resolved = resolveWebSearchInput(input, settings);

  const directUrl = getDirectUrlQuery(resolved.query);
  if (directUrl) {
    const directResult = await tryDirectUrlExtraction(
      directUrl,
      resolved,
      options,
      settings,
    );
    if (directResult) return directResult;
    if (options.signal?.aborted) {
      throw new Error("Web search was cancelled.");
    }
  }

  if (provider === "deepseek") {
    return runDeepSeekProvider(resolved, options);
  }

  try {
    return await runOpenCliPipeline(resolved, options, settings);
  } catch (error) {
    if (isCancellationError(error, options.signal)) throw error;

    const failure =
      error instanceof OpenCliPipelineError
        ? error.failure
        : classifyOpenCliFailure(readErrorMessage(error));
    const progress =
      error instanceof OpenCliPipelineError
        ? error.progress
        : createProgress(resolved);

    if (provider === "auto" && failure.kind !== "auth") {
      const attempt = await requestDeepSeekFallback(
        resolved,
        options,
        failure,
        progress,
        "after-opencli",
      );
      if (attempt.kind === "served") return attempt.result;
      return buildFailureResult(
        resolved,
        progress,
        failure,
        attempt.provenance,
      );
    }

    return buildFailureResult(resolved, progress, failure);
  }
}
