import {
  DEEPSEEK_ANTHROPIC_BASE,
  DEFAULT_DEEPSEEK_MODEL,
  readDeepSeekError,
} from "../shared/deepseek-api.ts";
import { DEEPSEEK_SUMMARY_TIMEOUT_MS } from "./constants.js";
import type { SearchFreshness, SearchMode, WebSearchSource } from "./types.js";

export interface SummarySource extends WebSearchSource {
  content?: string;
}

export interface SummaryPromptOptions {
  query: string;
  mode: SearchMode;
  freshness: SearchFreshness;
  sources: SummarySource[];
  maxCharsPerPage: number;
  maxTotalChars: number;
  maxTokens: number;
}

export interface SummarizeWithDeepSeekOptions {
  apiKey: string;
  query: string;
  mode: SearchMode;
  freshness: SearchFreshness;
  sources: SummarySource[];
  maxCharsPerPage: number;
  maxTotalChars: number;
  maxTokens: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const SUMMARY_SYSTEM_PROMPT = [
  "You are a web research assistant for another coding agent.",
  "Answer the user's question using only the numbered sources provided.",
  "Cite sources inline with bracketed numbers such as [1] or [2].",
  "Never cite a source number that is not listed.",
  "If the sources do not contain enough information, say what is missing instead of guessing.",
  "Return concise markdown and do not append a separate source list.",
].join(" ");

export function truncateSummaryText(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function formatSourceBlock(
  source: SummarySource,
  index: number,
  maxCharsPerPage: number,
  remainingChars: number,
): { text: string; usedChars: number } {
  const headerLines = [
    `[${index + 1}] ${source.title || source.url}`,
    `URL: ${source.url}`,
  ];
  if (source.snippet.trim()) {
    headerLines.push(`Snippet: ${source.snippet.trim()}`);
  }

  const header = headerLines.join("\n");
  const budget = Math.max(0, Math.min(maxCharsPerPage, remainingChars));
  const content = source.content
    ? truncateSummaryText(source.content, budget)
    : "";
  const text = content ? `${header}\nContent:\n${content}` : header;
  return { text, usedChars: text.length };
}

export function buildSummaryPrompt(options: {
  query: string;
  mode: SearchMode;
  freshness: SearchFreshness;
  sources: SummarySource[];
  maxCharsPerPage: number;
  maxTotalChars: number;
}): string {
  const sections: string[] = [
    `User query: ${options.query}`,
    `Search mode: ${options.mode}`,
    `Freshness: ${options.freshness}`,
    "",
    "Sources:",
  ];
  let remaining = options.maxTotalChars;

  for (const [index, source] of options.sources.entries()) {
    if (remaining <= 0) break;
    const block = formatSourceBlock(
      source,
      index,
      options.maxCharsPerPage,
      remaining,
    );
    sections.push(block.text, "");
    remaining -= block.usedChars;
  }

  return sections.join("\n").trim();
}

export function resolveSummaryModel(): string {
  return (
    process.env.DEEPSEEK_SUMMARY_MODEL?.trim() ||
    process.env.DEEPSEEK_SEARCH_MODEL?.trim() ||
    DEFAULT_DEEPSEEK_MODEL
  );
}

export function buildSummaryRequestBody(
  options: SummaryPromptOptions,
): Record<string, unknown> {
  return {
    model: resolveSummaryModel(),
    max_tokens: options.maxTokens,
    thinking: { type: "disabled" },
    system: SUMMARY_SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: buildSummaryPrompt(options),
      },
    ],
  };
}

export function parseSummaryResponse(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("DeepSeek summary response was not a JSON object.");
  }
  const record = payload as { content?: unknown; error?: unknown };
  if (record.error && typeof record.error === "object") {
    const message = (record.error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) {
      throw new Error(`DeepSeek summary API error: ${message.trim()}`);
    }
  }
  if (!Array.isArray(record.content)) {
    throw new Error("DeepSeek summary response did not contain content.");
  }
  const text = record.content
    .flatMap((block) => {
      if (
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        const value = (block as { text: string }).text.trim();
        return value ? [value] : [];
      }
      return [];
    })
    .join("\n")
    .trim();
  if (!text) {
    throw new Error("DeepSeek returned an empty summary.");
  }
  return text;
}

export function ensureCitationMarker(
  summary: string,
  sourceCount: number,
): string {
  const trimmed = summary.trim();
  if (sourceCount <= 0 || !trimmed) {
    return trimmed;
  }
  if (/\[\d+\]/.test(trimmed)) {
    return trimmed;
  }
  const markers = Array.from(
    { length: sourceCount },
    (_, index) => `[${index + 1}]`,
  ).join(" ");
  return `${trimmed}\n\nSources consulted: ${markers}`;
}

const mergeTimeoutSignal = (
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal => {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
};

export async function summarizeWithDeepSeek(
  options: SummarizeWithDeepSeekOptions,
): Promise<string> {
  const body = buildSummaryRequestBody(options);
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${DEEPSEEK_ANTHROPIC_BASE}/v1/messages`, {
    method: "POST",
    headers: {
      "x-api-key": options.apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: mergeTimeoutSignal(
      options.signal,
      options.timeoutMs ?? DEEPSEEK_SUMMARY_TIMEOUT_MS,
    ),
  });

  if (!response.ok) {
    const detail = await readDeepSeekError(response);
    throw new Error(`DeepSeek summary API ${response.status}: ${detail}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`DeepSeek summary returned invalid JSON: ${message}`);
  }
  const summary = parseSummaryResponse(payload);
  return ensureCitationMarker(summary, options.sources.length);
}
