import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sheetUrlKey } from "./lease.js";

export type DesignOwner = {
  designId: string;
  sessionId: string;
  cwd?: string;
  recordedAt: number;
};

export type SheetToolResult = {
  toolName: string;
  input: Record<string, unknown>;
  content: readonly unknown[];
  isError?: boolean;
};

const DESIGN_AUTHORING_TOOLS = new Set([
  "applyWebTransaction",
  "writeHtml",
  "editLayer",
  "setText",
  "styleTextRange",
  "setInteractions",
  "setVariables",
  "createFrame",
  "createPage",
  "importComponent",
  "insertIcon",
  "insertSvg",
  "insertShader",
  "styleIcon",
  "styleShader",
  "resetInstance",
  "confirmComponentSync",
  "linkComponentUsage",
  "captureWebsite",
  "applyBranch",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCreateDesignId(content: readonly unknown[]): string | undefined {
  for (const block of content) {
    if (!isRecord(block) || typeof block.text !== "string") continue;
    try {
      const parsed: unknown = JSON.parse(block.text);
      if (
        isRecord(parsed) &&
        typeof parsed.id === "string" &&
        parsed.id !== ""
      ) {
        return parsed.id;
      }
    } catch {}
  }
  return undefined;
}

export function designIdFromToolResult(
  result: SheetToolResult,
): string | undefined {
  if (result.isError) return undefined;
  const match = /^mcp__sheet__(.+)$/.exec(result.toolName);
  if (!match) return undefined;
  const tool = match[1];
  if (tool === "createDesign") return parseCreateDesignId(result.content);
  if (DESIGN_AUTHORING_TOOLS.has(tool)) {
    const designId = result.input.designId;
    return typeof designId === "string" && designId !== ""
      ? designId
      : undefined;
  }
  return undefined;
}

export function designIdsFromTranscript(entries: readonly unknown[]): string[] {
  const calls = new Map<
    string,
    { name: string; input: Record<string, unknown> }
  >();
  const ids = new Set<string>();

  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "message") continue;
    const message = entry.message;
    if (!isRecord(message)) continue;

    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (
          isRecord(block) &&
          block.type === "toolCall" &&
          typeof block.id === "string" &&
          typeof block.name === "string"
        ) {
          calls.set(block.id, {
            name: block.name,
            input: isRecord(block.arguments) ? block.arguments : {},
          });
        }
      }
      continue;
    }

    if (
      message.role !== "toolResult" ||
      message.isError === true ||
      typeof message.toolName !== "string"
    ) {
      continue;
    }
    const call =
      typeof message.toolCallId === "string"
        ? calls.get(message.toolCallId)
        : undefined;
    const designId = designIdFromToolResult({
      toolName: message.toolName,
      input: call?.input ?? {},
      content: Array.isArray(message.content) ? message.content : [],
    });
    if (designId) ids.add(designId);
  }

  return [...ids];
}

export function defaultOwnerDir(): string {
  return path.join(os.homedir(), ".pi", "agent", "sheet-owners");
}

function safeFileName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function ownerFilePath(
  ownerDir: string,
  url: string,
  designId: string,
): string {
  return path.join(
    ownerDir,
    sheetUrlKey(url),
    `${safeFileName(designId)}.json`,
  );
}

function parseDesignOwner(raw: string): DesignOwner | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (typeof value.designId !== "string" || value.designId === "") {
    return undefined;
  }
  if (typeof value.sessionId !== "string" || value.sessionId === "") {
    return undefined;
  }
  if (
    typeof value.recordedAt !== "number" ||
    !Number.isFinite(value.recordedAt)
  ) {
    return undefined;
  }
  if (value.cwd !== undefined && typeof value.cwd !== "string") {
    return undefined;
  }
  return {
    designId: value.designId,
    sessionId: value.sessionId,
    recordedAt: value.recordedAt,
    ...(typeof value.cwd === "string" && value.cwd !== ""
      ? { cwd: value.cwd }
      : {}),
  };
}

function createExclusiveFile(pathname: string, content: string): boolean {
  const temp = `${pathname}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, content, { mode: 0o600 });
    try {
      fs.linkSync(temp, pathname);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {}
  }
}

export function readDesignOwner(
  ownerDir: string,
  url: string,
  designId: string,
): DesignOwner | undefined {
  try {
    return parseDesignOwner(
      fs.readFileSync(ownerFilePath(ownerDir, url, designId), "utf8"),
    );
  } catch {
    return undefined;
  }
}

export function recordDesignOwner(
  ownerDir: string,
  url: string,
  owner: DesignOwner,
): boolean {
  const file = ownerFilePath(ownerDir, url, owner.designId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (createExclusiveFile(file, `${JSON.stringify(owner)}\n`)) {
    return true;
  }
  try {
    if (parseDesignOwner(fs.readFileSync(file, "utf8"))) return false;
    fs.unlinkSync(file);
  } catch {
    return false;
  }
  return createExclusiveFile(file, `${JSON.stringify(owner)}\n`);
}

export function listOwnedDesignIds(
  ownerDir: string,
  url: string,
  sessionId: string,
): string[] {
  const urlDir = path.join(ownerDir, sheetUrlKey(url));
  let entries: string[];
  try {
    entries = fs.readdirSync(urlDir).sort();
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const owner = parseDesignOwner(
        fs.readFileSync(path.join(urlDir, entry), "utf8"),
      );
      if (owner?.sessionId === sessionId) ids.push(owner.designId);
    } catch {}
  }
  return ids;
}
