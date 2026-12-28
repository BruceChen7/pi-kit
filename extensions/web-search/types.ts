import type { AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";

export type SearchMode = "fast" | "deep";
export type SearchFreshness = "cached" | "live";
export type DefuddleMode = "off" | "direct" | "fallback" | "both";
export type WebSearchProvider = "auto" | "opencli" | "deepseek" | "codex";
export type CodexFailureKind =
  | "transport"
  | "auth"
  | "rate_limit"
  | "timeout"
  | "budget"
  | "schema"
  | "empty_result"
  | "search_unavailable"
  | "cancelled"
  | "missing_cli"
  | "local_config"
  | "unknown";

export interface WebSearchInput {
  query: string;
  maxSources?: number;
  mode?: SearchMode;
  freshness?: SearchFreshness;
}

export interface WebSearchSource {
  title: string;
  url: string;
  snippet: string;
}

export interface CodexWebSearchOutput {
  summary: string;
  sources: WebSearchSource[];
}

export interface CodexFailureDetails {
  kind: CodexFailureKind;
  message: string;
  recoverable: boolean;
}

export interface WebSearchProgressDetails {
  query: string;
  mode: SearchMode;
  freshness: SearchFreshness;
  searchCount: number;
  searchQueries: string[];
  pageActions?: string[];
  latestQuery?: string;
  statusText?: string;
  statusEvents: string[];
  modelFallback?: ModelFallbackProvenance;
}

export interface RetryProvenance {
  retriedFromFast: true;
  originalMode: "fast";
  originalFreshness: SearchFreshness;
  fallbackReason: string;
}

export interface ModelFallbackProvenance {
  from: string;
  reason: string;
}

export interface DefuddleProvenance {
  directUrlQuery: boolean;
  reason: string;
  urls: string[];
}

/**
 * Where a served result came from after Codex failed. `error` is set when the
 * fallback was attempted and could not answer.
 */
export interface SearchFallbackProvenance {
  provider: string;
  reason: string;
  sourceCount: number;
  error?: string;
}

export interface OpenCliProvenance {
  adapter: string;
  attemptedAdapters: string[];
  pagesAttempted: number;
  pagesFetched: number;
  summaryProvider: string;
  freshnessTimeFilter?: string;
}

export interface CodexWebSearchDetails extends WebSearchProgressDetails {
  sourceCount: number;
  summary: string;
  sources: WebSearchSource[];
  truncated: boolean;
  fullOutputPath?: string;
  retry?: RetryProvenance;
  defuddle?: DefuddleProvenance;
  opencli?: OpenCliProvenance;
  deepseekFallback?: SearchFallbackProvenance;
  failure?: CodexFailureDetails;
}

export interface WebSearchSettings {
  provider: WebSearchProvider;
  defaultMode: SearchMode;
  fastFreshness: SearchFreshness;
  deepFreshness: SearchFreshness;
  fastMaxSources: number;
  deepMaxSources: number;
  /**
   * Codex model used when provider=codex. Empty string inherits the model from
   * the user's Codex config, which may not support the hosted web search tool.
   */
  codexModel: string;
  defuddleMode: DefuddleMode;
  fastTimeoutMs: number;
  deepTimeoutMs: number;
  defuddleTimeoutMs: number;
  fastQueryBudget: number;
  deepQueryBudget: number;
}

export interface RunCodexCommandOptions {
  args: string[];
  cwd: string;
  stdin?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onStdoutLine?: (line: string) => void;
}

export interface RunCodexCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RunCodexCommand = (
  options: RunCodexCommandOptions,
) => Promise<RunCodexCommandResult>;

export interface RunDefuddleCommandOptions {
  url: string;
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DefuddleParseResult {
  url: string;
  title: string;
  description: string;
  domain: string;
  author: string;
  published: string;
  wordCount: number;
  content: string;
}

export type RunDefuddleCommand = (
  options: RunDefuddleCommandOptions,
) => Promise<DefuddleParseResult>;

export interface WebSearchTurnState {
  fastModeExhausted: boolean;
}

export interface ExecuteCodexWebSearchOptions {
  cwd: string;
  signal?: AbortSignal;
  onUpdate?: AgentToolUpdateCallback<unknown>;
  runner?: RunCodexCommand;
  defuddleRunner?: RunDefuddleCommand;
  settings?: WebSearchSettings;
  turnState?: WebSearchTurnState;
}
