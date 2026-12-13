import fs from "node:fs";
import path from "node:path";

import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  SessionHeader,
} from "@earendil-works/pi-coding-agent";
import {
  copyToClipboard,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";

import { isStaleSessionContextError } from "../shared/stale-context.js";

const STATUS_KEY = "session-path-copy";
const STATUS_DURATION_MS = 2000;
const PERSIST_SNAPSHOT_FAILED_MESSAGE = "Failed to persist session snapshot";
const ACTIVATE_SESSION_FAILED_MESSAGE = "Failed to activate persisted session";

type StatusLevel = "info" | "warning";
type TimerRef = { value: ReturnType<typeof setTimeout> | null };
type CopySessionPathOptions = {
  copy?: (text: string) => void;
  clearTimerRef?: TimerRef;
};

type CopySessionPathResult =
  | { ok: true; path: string; persistedNow: boolean }
  | { ok: false; reason: string };

/**
 * 1.10.0 的 SessionManager 只公开了 `isPersisted()` 和 `setSessionFile()`：
 * 没有把内存 session 打开持久化的 API，也没有 sessionDir setter。这个扩展必须
 * 在原地改活着的那个实例，所以只保留这一处私有写入，并对字段形状做运行时校验
 * —— pi 一旦改名或改类型，就 fail closed（扩展提示失败、清掉快照），
 * 而不是静默绑定成功却一条都不落盘。
 */
type PersistBindings = {
  persist: boolean;
  sessionDir: string;
  setSessionFile: (sessionPath: string) => void;
};

const PERSIST_BINDINGS_UNSUPPORTED =
  "Session manager does not expose persistence bindings";

function persistBindings(
  sessionManager: SessionManager,
): PersistBindings | null {
  const candidate = sessionManager as unknown as Partial<PersistBindings>;
  if (typeof candidate.persist !== "boolean") return null;
  if (typeof candidate.sessionDir !== "string") return null;
  if (typeof candidate.setSessionFile !== "function") return null;
  return candidate as PersistBindings;
}

function showStatus(
  ctx: ExtensionContext,
  message: string,
  level: StatusLevel,
  clearTimerRef: TimerRef,
): void {
  if (ctx.hasUI) {
    ctx.ui.setStatus(STATUS_KEY, message);
    if (clearTimerRef.value) {
      clearTimeout(clearTimerRef.value);
    }
    clearTimerRef.value = setTimeout(() => {
      try {
        ctx.ui.setStatus(STATUS_KEY, undefined);
      } catch (error) {
        if (!isStaleSessionContextError(error)) {
          throw error;
        }
      } finally {
        clearTimerRef.value = null;
      }
    }, STATUS_DURATION_MS);
    return;
  }

  ctx.ui.notify(message, level);
}

export function trimToNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function persistSessionSnapshot(
  cwd: string,
  header: SessionHeader,
  entries: SessionEntry[],
): string | null {
  const persisted = SessionManager.create(cwd);
  const persistedPath = trimToNull(persisted.getSessionFile());
  const persistedHeader = persisted.getHeader();

  if (!persistedPath || !persistedHeader) {
    return null;
  }

  const parentSession = trimToNull(header.parentSession);
  const snapshotHeader: SessionHeader = {
    ...persistedHeader,
    parentSession: parentSession ?? undefined,
  };

  const lines = [
    JSON.stringify(snapshotHeader),
    ...entries.map((entry) => JSON.stringify(entry)),
  ];

  fs.mkdirSync(path.dirname(persistedPath), { recursive: true });
  fs.writeFileSync(persistedPath, `${lines.join("\n")}\n`, "utf8");

  return persistedPath;
}

export function activatePersistedSession(
  sessionManager: ExtensionContext["sessionManager"],
  sessionPath: string,
): void {
  if (!(sessionManager instanceof SessionManager)) {
    throw new Error("Session manager cannot be rebound from shortcut context");
  }

  const bindings = persistBindings(sessionManager);
  if (!bindings) {
    throw new Error(PERSIST_BINDINGS_UNSUPPORTED);
  }

  bindings.persist = true;
  bindings.sessionDir = path.dirname(sessionPath);
  bindings.setSessionFile(sessionPath);

  if (!sessionManager.isPersisted()) {
    throw new Error(PERSIST_BINDINGS_UNSUPPORTED);
  }
}

function cleanupSessionFile(sessionPath: string): void {
  try {
    fs.rmSync(sessionPath, { force: true });
  } catch {
    // Best effort cleanup only.
  }
}

export async function copyCurrentSessionPath(
  ctx: ExtensionContext,
  options: CopySessionPathOptions = {},
): Promise<CopySessionPathResult> {
  const clearTimerRef = options.clearTimerRef ?? { value: null };
  const copy = options.copy ?? copyToClipboard;
  const existingPath = trimToNull(ctx.sessionManager.getSessionFile());

  if (existingPath) {
    copy(existingPath);
    showStatus(ctx, "Copied session path to clipboard", "info", clearTimerRef);
    return { ok: true, path: existingPath, persistedNow: false };
  }

  const header = ctx.sessionManager.getHeader();
  if (!header) {
    showStatus(ctx, "No session snapshot available", "warning", clearTimerRef);
    return { ok: false, reason: "missing-session-header" };
  }

  const entries = ctx.sessionManager.getEntries();

  let persistedPath: string | null;
  try {
    persistedPath = persistSessionSnapshot(ctx.cwd, header, entries);
  } catch {
    showStatus(ctx, PERSIST_SNAPSHOT_FAILED_MESSAGE, "warning", clearTimerRef);
    return { ok: false, reason: "persist-session-snapshot-failed" };
  }

  if (!persistedPath) {
    showStatus(ctx, PERSIST_SNAPSHOT_FAILED_MESSAGE, "warning", clearTimerRef);
    return { ok: false, reason: "missing-persisted-session-path" };
  }

  try {
    activatePersistedSession(ctx.sessionManager, persistedPath);
  } catch {
    cleanupSessionFile(persistedPath);
    showStatus(ctx, ACTIVATE_SESSION_FAILED_MESSAGE, "warning", clearTimerRef);
    return { ok: false, reason: "activate-persisted-session-failed" };
  }

  const activePath = trimToNull(ctx.sessionManager.getSessionFile());
  if (!activePath) {
    cleanupSessionFile(persistedPath);
    showStatus(ctx, ACTIVATE_SESSION_FAILED_MESSAGE, "warning", clearTimerRef);
    return { ok: false, reason: "missing-active-session-path" };
  }

  copy(activePath);
  showStatus(
    ctx,
    "Persisted session, switched, and copied path",
    "info",
    clearTimerRef,
  );

  return { ok: true, path: activePath, persistedNow: true };
}

export default function sessionPathCopyExtension(pi: ExtensionAPI) {
  const clearTimerRef: TimerRef = { value: null };

  pi.registerShortcut(Key.ctrlShift("j"), {
    description: "Copy current session JSONL path (Ctrl+Shift+J)",
    handler: async (ctx) => {
      await copyCurrentSessionPath(ctx, { clearTimerRef });
    },
  });
}
