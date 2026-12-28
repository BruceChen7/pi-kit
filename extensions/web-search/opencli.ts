import { spawn } from "node:child_process";
import { parseOpencliArray } from "../shared/opencli-output.ts";
import {
  OPENCLI_READ_TIMEOUT_MS,
  OPENCLI_SEARCH_TIMEOUT_MS,
} from "./constants.js";

export type OpenCliSearchAdapter = "google" | "duckduckgo" | "brave";

export const OPENCLI_SEARCH_ADAPTERS: readonly OpenCliSearchAdapter[] = [
  "google",
  "duckduckgo",
  "brave",
];

export interface OpenCliSearchResult {
  adapter: OpenCliSearchAdapter;
  title: string;
  url: string;
  snippet: string;
}

export interface OpenCliSearchOptions {
  limit: number;
  duckDuckGoTimeFilter?: "w";
}

export interface RunOpenCliCommandOptions {
  args: string[];
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RunOpenCliCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RunOpenCliCommand = (
  options: RunOpenCliCommandOptions,
) => Promise<RunOpenCliCommandResult>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isHttpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};

const clampLimit = (value: number, min: number, max: number): number =>
  Math.min(Math.max(Math.trunc(value), min), max);

export function buildOpenCliSearchArgs(
  adapter: OpenCliSearchAdapter,
  query: string,
  options: OpenCliSearchOptions,
): string[] {
  const limit =
    adapter === "duckduckgo"
      ? clampLimit(options.limit, 1, 10)
      : adapter === "brave"
        ? clampLimit(options.limit, 1, 18)
        : clampLimit(options.limit, 1, 100);
  const args = [
    adapter,
    "search",
    query,
    "--limit",
    String(limit),
    "--format",
    "json",
  ];

  if (adapter === "duckduckgo" && options.duckDuckGoTimeFilter) {
    args.push("--time", options.duckDuckGoTimeFilter);
  }

  return args;
}

export function parseOpenCliSearchResults(
  json: string,
  adapter: OpenCliSearchAdapter,
): OpenCliSearchResult[] {
  const rows = parseOpencliArray<unknown>(json);
  const results: OpenCliSearchResult[] = [];
  const seenUrls = new Set<string>();

  for (const row of rows) {
    if (!isRecord(row)) continue;
    const url = typeof row.url === "string" ? row.url.trim() : "";
    if (!url || !isHttpUrl(url) || seenUrls.has(url)) continue;

    const title =
      typeof row.title === "string" && row.title.trim()
        ? row.title.trim()
        : url;
    const snippet = typeof row.snippet === "string" ? row.snippet.trim() : "";
    seenUrls.add(url);
    results.push({ adapter, title, url, snippet });
  }

  return results;
}

export function buildOpenCliReadArgs(url: string): string[] {
  return [
    "web",
    "read",
    "--url",
    url,
    "--stdout",
    "true",
    "--download-images",
    "false",
    "--wait",
    "1",
  ];
}

const UPDATE_NOTICE_PATTERNS = [
  /^\s*Update available:/i,
  /^\s*Run:\s*npm (?:install|i) -g /i,
];

export function stripOpenCliNotices(stdout: string): string {
  const lines = stdout.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0) {
    const last = lines[lines.length - 1] ?? "";
    if (
      last.trim() === "" ||
      UPDATE_NOTICE_PATTERNS.some((pattern) => pattern.test(last))
    ) {
      lines.pop();
      continue;
    }
    break;
  }
  return lines.join("\n").trim();
}

export async function readPageWithOpenCli(options: {
  url: string;
  cwd: string;
  signal?: AbortSignal;
  runner: RunOpenCliCommand;
  timeoutMs?: number;
}): Promise<string> {
  const result = await options.runner({
    args: buildOpenCliReadArgs(options.url),
    cwd: options.cwd,
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs ?? OPENCLI_READ_TIMEOUT_MS,
  });
  if (result.code !== 0) {
    throw new Error(
      `OpenCLI web read failed for ${options.url}: ${(result.stderr || result.stdout || `exit code ${result.code}`).trim()}`,
    );
  }
  const content = stripOpenCliNotices(result.stdout);
  if (!content) {
    throw new Error(`OpenCLI web read returned no content for ${options.url}.`);
  }
  return content;
}

export async function runOpenCliCommand(
  options: RunOpenCliCommandOptions,
): Promise<RunOpenCliCommandResult> {
  const command = process.env.PI_OPENCLI_PATH?.trim() || "opencli";
  const timeoutMs = options.timeoutMs ?? OPENCLI_SEARCH_TIMEOUT_MS;

  return await new Promise<RunOpenCliCommandResult>((resolve, reject) => {
    const child = spawn(command, options.args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timeoutId: NodeJS.Timeout | undefined;

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      options.signal?.removeEventListener("abort", onAbort);
      callback();
    };

    const onAbort = (): void => {
      child.kill("SIGTERM");
      const reason: unknown = options.signal?.reason;
      const error =
        reason instanceof Error
          ? reason
          : new Error(
              typeof reason === "string"
                ? reason
                : "OpenCLI command was cancelled.",
            );
      finish(() => reject(error));
    };

    if (options.signal?.aborted) {
      onAbort();
      return;
    }

    timeoutId = setTimeout(() => {
      child.kill("SIGTERM");
      finish(() => {
        reject(
          new Error(
            `OpenCLI timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`,
          ),
        );
      });
    }, timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        finish(() =>
          reject(
            new Error(
              "Could not find `opencli` in PATH. Install OpenCLI and start its browser bridge (`opencli doctor`).",
            ),
          ),
        );
        return;
      }
      finish(() =>
        reject(new Error(`Failed to start OpenCLI: ${error.message}`)),
      );
    });

    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("close", (code) => {
      finish(() => resolve({ code: code ?? 1, stdout, stderr }));
    });
  });
}
