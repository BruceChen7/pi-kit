import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_DEEP_MAX_SOURCES,
  DEFAULT_FAST_MAX_SOURCES,
  DEFAULT_WEB_SEARCH_PROVIDER,
  DEFUDDLE_TIMEOUT_MS,
  MAX_ALLOWED_SOURCES,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
} from "./constants.js";
import type {
  DefuddleMode,
  SearchFreshness,
  SearchMode,
  WebSearchProvider,
  WebSearchSettings,
} from "./types.js";

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  provider: DEFAULT_WEB_SEARCH_PROVIDER,
  defaultMode: "fast",
  fastFreshness: "cached",
  deepFreshness: "live",
  fastMaxSources: DEFAULT_FAST_MAX_SOURCES,
  deepMaxSources: DEFAULT_DEEP_MAX_SOURCES,
  defuddleMode: "on",
  defuddleTimeoutMs: DEFUDDLE_TIMEOUT_MS,
};

export const SETTINGS_PATH = join(
  homedir(),
  ".pi",
  "agent",
  "pi-web-search.settings.json",
);

export async function loadSettings(
  path = SETTINGS_PATH,
): Promise<WebSearchSettings> {
  try {
    const raw = await readFile(path, "utf-8");
    try {
      return normalizeSettings(JSON.parse(raw) as unknown);
    } catch {
      return { ...DEFAULT_WEB_SEARCH_SETTINGS };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ...DEFAULT_WEB_SEARCH_SETTINGS };
    }
    throw error;
  }
}

export async function saveSettings(
  settings: Partial<WebSearchSettings>,
  path = SETTINGS_PATH,
): Promise<WebSearchSettings> {
  const normalized = normalizeSettings(settings);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(normalized, null, 2)}\n`, "utf-8");
  return normalized;
}

export function formatSettings(settings: WebSearchSettings): string {
  return [
    "Search provider:",
    `  Provider: ${settings.provider}`,
    "",
    "Search defaults:",
    `  Default mode: ${settings.defaultMode}`,
    `  Fast freshness: ${settings.fastFreshness}`,
    `  Deep freshness: ${settings.deepFreshness}`,
    `  Fast max sources: ${settings.fastMaxSources}`,
    `  Deep max sources: ${settings.deepMaxSources}`,
    "",
    "Defuddle behavior:",
    `  Mode: ${settings.defuddleMode}`,
    `  Timeout: ${formatDuration(settings.defuddleTimeoutMs)}`,
  ].join("\n");
}

export function normalizeSettings(value: unknown): WebSearchSettings {
  const candidate = value && typeof value === "object" ? value : {};
  const typedCandidate = candidate as {
    provider?: unknown;
    defaultMode?: unknown;
    fastFreshness?: unknown;
    deepFreshness?: unknown;
    fastMaxSources?: unknown;
    deepMaxSources?: unknown;
    defuddleMode?: unknown;
    defuddleTimeoutMs?: unknown;
  };

  return {
    provider: asProvider(
      typedCandidate.provider,
      DEFAULT_WEB_SEARCH_SETTINGS.provider,
    ),
    defaultMode: asMode(
      typedCandidate.defaultMode,
      DEFAULT_WEB_SEARCH_SETTINGS.defaultMode,
    ),
    fastFreshness: asFreshness(
      typedCandidate.fastFreshness,
      DEFAULT_WEB_SEARCH_SETTINGS.fastFreshness,
    ),
    deepFreshness: asFreshness(
      typedCandidate.deepFreshness,
      DEFAULT_WEB_SEARCH_SETTINGS.deepFreshness,
    ),
    fastMaxSources: asIntegerInRange(
      typedCandidate.fastMaxSources,
      1,
      MAX_ALLOWED_SOURCES,
      DEFAULT_WEB_SEARCH_SETTINGS.fastMaxSources,
    ),
    deepMaxSources: asIntegerInRange(
      typedCandidate.deepMaxSources,
      1,
      MAX_ALLOWED_SOURCES,
      DEFAULT_WEB_SEARCH_SETTINGS.deepMaxSources,
    ),
    defuddleMode: asDefuddleMode(
      typedCandidate.defuddleMode,
      DEFAULT_WEB_SEARCH_SETTINGS.defuddleMode,
    ),
    defuddleTimeoutMs: asIntegerInRange(
      typedCandidate.defuddleTimeoutMs,
      MIN_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
      DEFAULT_WEB_SEARCH_SETTINGS.defuddleTimeoutMs,
    ),
  };
}

function formatDuration(value: number): string {
  if (value % 1_000 === 0) {
    return `${value / 1_000}s (${value} ms)`;
  }
  return `${value} ms`;
}

function asProvider(
  value: unknown,
  fallback: WebSearchProvider,
): WebSearchProvider {
  return value === "auto" || value === "opencli" || value === "deepseek"
    ? value
    : fallback;
}

function asMode(value: unknown, fallback: SearchMode): SearchMode {
  return value === "fast" || value === "deep" ? value : fallback;
}

function asFreshness(
  value: unknown,
  fallback: SearchFreshness,
): SearchFreshness {
  return value === "cached" || value === "live" ? value : fallback;
}

function asDefuddleMode(value: unknown, fallback: DefuddleMode): DefuddleMode {
  if (value === "off") return "off";
  if (
    value === "on" ||
    value === "direct" ||
    value === "fallback" ||
    value === "both"
  ) {
    return "on";
  }
  return fallback;
}

function asIntegerInRange(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }

  const rounded = Math.trunc(value);
  if (rounded < min || rounded > max) {
    return fallback;
  }

  return rounded;
}
