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

export interface SummaryCompletionRequest {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
  signal?: AbortSignal;
}

export type SummaryCompletion = (
  request: SummaryCompletionRequest,
) => Promise<string>;

export interface SummarizeSourcesOptions extends SummaryPromptOptions {
  completeSummary: SummaryCompletion;
  signal?: AbortSignal;
}

export const SUMMARY_SYSTEM_PROMPT = [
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

export async function summarizeSources(
  options: SummarizeSourcesOptions,
): Promise<string> {
  const userPrompt = buildSummaryPrompt(options);
  const text = (
    await options.completeSummary({
      systemPrompt: SUMMARY_SYSTEM_PROMPT,
      userPrompt,
      maxTokens: options.maxTokens,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  ).trim();
  if (!text) {
    throw new Error("Summary provider returned an empty summary.");
  }
  return ensureCitationMarker(text, options.sources.length);
}
