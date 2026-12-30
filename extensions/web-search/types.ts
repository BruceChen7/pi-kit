export type SearchMode = "fast" | "deep";
export type SearchFreshness = "cached" | "live";
export type DefuddleMode = "off" | "on";
export type WebSearchProvider = "auto" | "opencli" | "deepseek";
export type WebSearchFailureKind =
  | "transport"
  | "auth"
  | "rate_limit"
  | "timeout"
  | "search_unavailable"
  | "missing_cli"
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

export interface WebSearchFailureDetails {
  kind: WebSearchFailureKind;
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
}

export interface DefuddleProvenance {
  directUrlQuery: boolean;
  reason: string;
  urls: string[];
}

/**
 * Where a served result came from after OpenCLI search failed. `error` is set
 * when the fallback was attempted and could not answer.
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

export interface WebSearchDetails extends WebSearchProgressDetails {
  sourceCount: number;
  summary: string;
  sources: WebSearchSource[];
  truncated: boolean;
  fullOutputPath?: string;
  defuddle?: DefuddleProvenance;
  opencli?: OpenCliProvenance;
  deepseekFallback?: SearchFallbackProvenance;
  failure?: WebSearchFailureDetails;
}

export interface WebSearchSettings {
  provider: WebSearchProvider;
  defaultMode: SearchMode;
  fastFreshness: SearchFreshness;
  deepFreshness: SearchFreshness;
  fastMaxSources: number;
  deepMaxSources: number;
  defuddleMode: DefuddleMode;
  defuddleTimeoutMs: number;
}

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
