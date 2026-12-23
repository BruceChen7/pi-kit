import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type SheetConfig = {
  url: string;
  inbox: boolean;
  pollMs: number;
};

export type SheetConfigLoad =
  | { ok: true; config: SheetConfig; source: string }
  | { ok: false; message: string };

type ConfigError = {
  kind: "invalid";
  source: string;
  detail: string;
};

type Env = Record<string, string | undefined>;

export const DEFAULT_URL = "http://127.0.0.1:4100/mcp";
export const DEFAULT_POLL_MS = 3000;
export const MIN_POLL_MS = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

export function defaultConfigPath(): string {
  return (
    process.env.SHEET_CONFIG_PATH?.trim() ||
    path.join(os.homedir(), ".pi", "agent", "sheet.json")
  );
}

export function parseSheetConfig(
  raw: unknown,
  source: string,
): SheetConfig | ConfigError {
  if (!isRecord(raw)) {
    return {
      kind: "invalid",
      source,
      detail: "expected a JSON object",
    };
  }

  const url = nonEmpty(raw.url) ?? DEFAULT_URL;
  if (!URL.canParse(url)) {
    return {
      kind: "invalid",
      source,
      detail: `url is not a URL: ${url}`,
    };
  }

  const inbox = raw.inbox;
  if (inbox !== undefined && typeof inbox !== "boolean") {
    return {
      kind: "invalid",
      source,
      detail: "inbox must be true or false",
    };
  }

  const poll = raw.pollMs;
  let pollMs = DEFAULT_POLL_MS;
  if (poll !== undefined) {
    if (
      typeof poll !== "number" ||
      !Number.isFinite(poll) ||
      poll < MIN_POLL_MS
    ) {
      return {
        kind: "invalid",
        source,
        detail: `pollMs must be a number >= ${MIN_POLL_MS}`,
      };
    }
    pollMs = Math.floor(poll);
  }

  return { url, inbox: inbox ?? true, pollMs };
}

function parseBoolEnv(value: string | undefined): boolean | undefined {
  const normalized = nonEmpty(value)?.toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "on") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "off") {
    return false;
  }
  return undefined;
}

export function applyEnvOverrides(
  config: SheetConfig,
  env: Env = process.env,
): SheetConfig {
  const url = nonEmpty(env.SHEET_MCP_URL);
  const inbox = parseBoolEnv(env.SHEET_INBOX);
  const pollRaw = nonEmpty(env.SHEET_INBOX_POLL_MS);
  const poll = pollRaw === undefined ? Number.NaN : Number(pollRaw);
  return {
    ...config,
    ...(url ? { url } : {}),
    ...(inbox !== undefined ? { inbox } : {}),
    ...(Number.isFinite(poll) && poll >= MIN_POLL_MS
      ? { pollMs: Math.floor(poll) }
      : {}),
  };
}

export function readSheetConfig(
  configPath: string,
  env: Env = process.env,
): SheetConfigLoad {
  let text: string;
  try {
    text = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    if (isMissingFile(error)) {
      const defaults = parseSheetConfig({}, "defaults");
      if ("kind" in defaults) {
        return {
          ok: false,
          message: `sheet config defaults: ${defaults.detail}`,
        };
      }
      return {
        ok: true,
        config: applyEnvOverrides(defaults, env),
        source: "defaults",
      };
    }
    return {
      ok: false,
      message: `sheet config ${configPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      message: `sheet config ${configPath}: invalid JSON (${
        error instanceof Error ? error.message : String(error)
      })`,
    };
  }

  const parsed = parseSheetConfig(raw, configPath);
  if ("kind" in parsed) {
    return {
      ok: false,
      message: `sheet config ${parsed.source}: ${parsed.detail}`,
    };
  }
  return {
    ok: true,
    config: applyEnvOverrides(parsed, env),
    source: configPath,
  };
}

export function writeSheetConfig(
  configPath: string,
  config: SheetConfig,
): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const temp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(
    temp,
    `${JSON.stringify(
      { url: config.url, inbox: config.inbox, pollMs: config.pollMs },
      null,
      2,
    )}\n`,
  );
  fs.renameSync(temp, configPath);
}
