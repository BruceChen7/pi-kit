import { MAX_ALLOWED_SOURCES } from "./constants.js";
import { DEFAULT_WEB_SEARCH_SETTINGS } from "./settings.js";
import type {
  SearchFreshness,
  SearchMode,
  WebSearchInput,
  WebSearchSettings,
} from "./types.js";

const LIVE_FRESHNESS_QUERY_PATTERN =
  /\b(today|latest|current|now|weather|price|breaking|urgent)\b/iu;

export interface ResolvedWebSearchInput {
  query: string;
  maxSources: number;
  mode: SearchMode;
  freshness: SearchFreshness;
}

function clampMaxSources(value: number): number {
  if (!Number.isFinite(value)) {
    return 1;
  }

  const rounded = Math.trunc(value);
  return Math.min(Math.max(rounded, 1), MAX_ALLOWED_SOURCES);
}

export function normalizeMaxSources(
  maxSources?: number,
  fallback = DEFAULT_WEB_SEARCH_SETTINGS.fastMaxSources,
): number {
  if (maxSources === undefined || Number.isNaN(maxSources)) {
    return clampMaxSources(fallback);
  }

  return clampMaxSources(maxSources);
}

export function normalizeQuery(query: string): string {
  const normalized = query.trim();
  if (!normalized) {
    throw new Error("web_search requires a non-empty query.");
  }
  return normalized;
}

export function resolveSearchMode(
  input: WebSearchInput,
  defaultMode = DEFAULT_WEB_SEARCH_SETTINGS.defaultMode,
): SearchMode {
  return input.mode ?? defaultMode;
}

export function isLiveFreshnessQuery(query: string): boolean {
  return LIVE_FRESHNESS_QUERY_PATTERN.test(normalizeQuery(query));
}

export function resolveSearchFreshness(
  input: WebSearchInput,
  mode: SearchMode,
  fastFreshness = DEFAULT_WEB_SEARCH_SETTINGS.fastFreshness,
  deepFreshness = DEFAULT_WEB_SEARCH_SETTINGS.deepFreshness,
): SearchFreshness {
  if (input.freshness) {
    return input.freshness;
  }

  if (mode === "fast" && isLiveFreshnessQuery(input.query)) {
    return "live";
  }

  return mode === "deep" ? deepFreshness : fastFreshness;
}

function resolveDefaultMaxSources(
  mode: SearchMode,
  settings: WebSearchSettings,
): number {
  return mode === "deep" ? settings.deepMaxSources : settings.fastMaxSources;
}

export function resolveWebSearchInput(
  input: WebSearchInput,
  settings = DEFAULT_WEB_SEARCH_SETTINGS,
): ResolvedWebSearchInput {
  const query = normalizeQuery(input.query);
  const mode = resolveSearchMode(input, settings.defaultMode);
  return {
    query,
    maxSources: normalizeMaxSources(
      input.maxSources,
      resolveDefaultMaxSources(mode, settings),
    ),
    mode,
    freshness: resolveSearchFreshness(
      { ...input, query },
      mode,
      settings.fastFreshness,
      settings.deepFreshness,
    ),
  };
}
