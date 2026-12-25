import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSheetClient, type SheetDesign } from "./client.js";
import {
  DEFAULT_URL,
  defaultConfigPath,
  readSheetConfig,
  type SheetConfig,
  writeSheetConfig,
} from "./config.js";
import {
  claimIdsFor,
  formatAssignmentMessage,
  freshAssignments,
  isClaimableForPi,
  recordNotified,
} from "./inbox.js";
import {
  acquireLease,
  defaultLeaseDir,
  defaultLeasePath,
  LEASE_TTL_MS,
  newLeaseToken,
  releaseLease,
  renewLease,
} from "./lease.js";
import {
  footerText,
  type InboxState,
  initialInboxState,
  isCurrentRun,
  isInboxEnabled,
  leaseOf,
  pollDelayMs,
  startInbox as startInboxState,
  statusSummary,
  stopInbox as stopInboxState,
  tickFailed,
  tickStandby,
  tickSucceeded,
  tickWithLease,
} from "./lifecycle.js";
import {
  defaultOwnerDir,
  designIdFromToolResult,
  designIdsFromTranscript,
  listOwnedDesignIds,
  readDesignOwner,
  recordDesignOwner,
} from "./owner.js";

const STATUS_KEY = "sheet";
const USAGE = "usage: /sheet <status | inbox <on|off>>";
const MCP_DESCRIPTION =
  "Sheet: local-first infinite-canvas design app — read/edit designs, comments, frames, screenshots and exports";

type Timer = { cancel(): void };
type Schedule = (fn: () => void, ms: number) => Timer;
type NotifyLevel = "info" | "warning" | "error";

type ShellContext = {
  ui: {
    setStatus(key: string, text?: string): void;
    notify(message: string, level?: NotifyLevel): void;
  };
  isIdle?: () => boolean;
  cwd?: string;
  sessionManager?: {
    getSessionId(): string;
    getEntries?(): readonly unknown[];
  };
};

export type SheetExtensionOptions = {
  configPath?: () => string;
  leaseDir?: () => string;
  ownerDir?: () => string;
  fetchImpl?: typeof fetch;
  schedule?: Schedule;
  now?: () => number;
  env?: Record<string, string | undefined>;
};

const defaultSchedule: Schedule = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(handle) };
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createSheetExtension(options: SheetExtensionOptions = {}) {
  const configPath = options.configPath ?? defaultConfigPath;
  const leaseDir = options.leaseDir ?? defaultLeaseDir;
  const ownerDir = options.ownerDir ?? defaultOwnerDir;
  const schedule = options.schedule ?? defaultSchedule;
  const now = options.now ?? Date.now;

  return (pi: ExtensionAPI): void => {
    const load = () => readSheetConfig(configPath(), options.env);
    const initial = load();
    const initialConfig = initial.ok ? initial.config : undefined;

    const runtime: { state: InboxState; timer?: Timer } = {
      state: initialInboxState(initialConfig?.inbox ?? false),
    };

    const render = (ctx: ShellContext): void => {
      ctx.ui.setStatus(STATUS_KEY, footerText(runtime.state));
    };

    const transition = (next: InboxState, ctx: ShellContext): void => {
      if (next === runtime.state) return;
      runtime.state = next;
      render(ctx);
    };

    const cancelTimer = (): void => {
      runtime.timer?.cancel();
      runtime.timer = undefined;
    };

    const releaseStateLease = (): void => {
      const lease = leaseOf(runtime.state);
      if (lease) releaseLease(lease, { now: now() });
    };

    const stopInbox = (ctx: ShellContext, enabled: boolean): void => {
      cancelTimer();
      releaseStateLease();
      transition(stopInboxState(runtime.state, enabled), ctx);
    };

    const backfillOwnership = (ctx: ShellContext, url: string): void => {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (!sessionId) return;
      const entries = ctx.sessionManager?.getEntries?.() ?? [];
      for (const designId of designIdsFromTranscript(entries)) {
        recordDesignOwner(ownerDir(), url, {
          designId,
          sessionId,
          ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
          recordedAt: now(),
        });
      }
    };

    const startInbox = (config: SheetConfig, ctx: ShellContext): void => {
      cancelTimer();
      releaseStateLease();
      transition(startInboxState(runtime.state, config.inbox), ctx);
      const generation = runtime.state.generation;
      if (!isCurrentRun(runtime.state, generation)) return;

      const client = createSheetClient({
        url: config.url,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      const seen = new Map<string, string>();
      const leaseFile = defaultLeasePath(leaseDir(), config.url);
      const leaseTtlMs = Math.max(LEASE_TTL_MS, config.pollMs * 3);
      const sessionId = ctx.sessionManager?.getSessionId?.();

      const send = (message: string, busy: boolean): void => {
        if (!busy && typeof ctx.isIdle === "function" && ctx.isIdle()) {
          pi.sendUserMessage(message);
        } else {
          pi.sendUserMessage(message, { deliverAs: "followUp" });
        }
      };

      const clearLeaseState = (): void => {
        transition(tickWithLease(runtime.state, generation, null), ctx);
      };

      const dropStateLease = (): void => {
        const held = leaseOf(runtime.state);
        if (held) releaseLease(held, { now: now() });
        clearLeaseState();
      };

      const tick = async (): Promise<void> => {
        if (!isCurrentRun(runtime.state, generation)) return;
        try {
          const ownedIds = sessionId
            ? listOwnedDesignIds(ownerDir(), config.url, sessionId)
            : [];
          let lease = leaseOf(runtime.state);
          let fallbackActive = false;

          if (ownedIds.length === 0) {
            if (lease) {
              const renewed = renewLease(lease, {
                now: now(),
                ttlMs: leaseTtlMs,
              });
              if (renewed === "renewed") {
                fallbackActive = true;
              } else if (renewed === "busy") {
                return;
              } else {
                clearLeaseState();
                lease = null;
              }
            }
            if (!lease) {
              const acquired = acquireLease({
                path: leaseFile,
                token: newLeaseToken(),
                now: now(),
                ttlMs: leaseTtlMs,
              });
              if (acquired.kind === "held") {
                transition(tickStandby(runtime.state, generation), ctx);
                return;
              }
              lease = acquired.lease;
              fallbackActive = true;
              transition(tickWithLease(runtime.state, generation, lease), ctx);
            }
          } else {
            if (lease) {
              const renewed = renewLease(lease, {
                now: now(),
                ttlMs: leaseTtlMs,
              });
              if (renewed === "renewed") {
                fallbackActive = true;
              } else if (renewed === "lost") {
                clearLeaseState();
                lease = null;
              }
            }
            if (!lease) {
              const acquired = acquireLease({
                path: leaseFile,
                token: newLeaseToken(),
                now: now(),
                ttlMs: leaseTtlMs,
              });
              if (acquired.kind === "acquired") {
                lease = acquired.lease;
                fallbackActive = true;
                transition(
                  tickWithLease(runtime.state, generation, lease),
                  ctx,
                );
              }
            }
          }
          if (!isCurrentRun(runtime.state, generation)) return;

          const designs = await client.listDesigns();
          if (!isCurrentRun(runtime.state, generation)) return;

          const mine: SheetDesign[] = [];
          const unowned: SheetDesign[] = [];
          for (const design of designs) {
            const owner = readDesignOwner(ownerDir(), config.url, design.id);
            if (!owner) unowned.push(design);
            else if (sessionId && owner.sessionId === sessionId) {
              mine.push(design);
            }
          }

          if (unowned.length === 0 && leaseOf(runtime.state)) {
            dropStateLease();
            lease = null;
            fallbackActive = false;
          }

          const toProcess = [...mine, ...(fallbackActive ? unowned : [])];
          if (toProcess.length === 0) {
            if (designs.length === 0) {
              transition(tickSucceeded(runtime.state, generation, 0), ctx);
            } else {
              if (leaseOf(runtime.state)) dropStateLease();
              transition(tickStandby(runtime.state, generation), ctx);
            }
            return;
          }

          let sent = false;
          for (const design of toProcess) {
            if (!isCurrentRun(runtime.state, generation)) return;
            const owner = readDesignOwner(ownerDir(), config.url, design.id);
            const isMine = !!owner && owner.sessionId === sessionId;
            if (owner && !isMine) continue;
            if (!owner && !fallbackActive) continue;

            const threads = await client.listComments(design.id);
            if (!isCurrentRun(runtime.state, generation)) return;
            const current = now();
            const claimable = threads.filter((thread) =>
              isClaimableForPi(thread, current),
            );
            const fresh = freshAssignments(threads, seen, current);
            if (fresh.length === 0) continue;
            const claimIds = claimIdsFor(fresh, claimable);
            const message = formatAssignmentMessage({
              designId: design.id,
              ...(design.name === undefined ? {} : { designName: design.name }),
              threads: fresh,
              claimIds,
            });

            const ownerNow = readDesignOwner(ownerDir(), config.url, design.id);
            const mineNow = !!ownerNow && ownerNow.sessionId === sessionId;
            if (ownerNow && !mineNow) continue;
            if (!ownerNow) {
              if (!fallbackActive) continue;
              const leaseNow = leaseOf(runtime.state);
              if (!leaseNow) {
                fallbackActive = false;
                continue;
              }
              const renewed = renewLease(leaseNow, {
                now: now(),
                ttlMs: leaseTtlMs,
              });
              if (renewed === "lost") {
                fallbackActive = false;
                lease = null;
                clearLeaseState();
                continue;
              }
              if (renewed === "busy") continue;
            }
            send(message, sent);
            sent = true;
            recordNotified(seen, fresh);
          }

          const reportCount =
            mine.length +
            (fallbackActive && unowned.length > 0 ? unowned.length : 0);
          if (reportCount === 0 && designs.length > 0) {
            if (leaseOf(runtime.state)) dropStateLease();
            transition(tickStandby(runtime.state, generation), ctx);
          } else {
            transition(
              tickSucceeded(runtime.state, generation, reportCount),
              ctx,
            );
          }
        } catch (error) {
          transition(
            tickFailed(runtime.state, generation, errorMessage(error)),
            ctx,
          );
        } finally {
          if (isCurrentRun(runtime.state, generation)) {
            runtime.timer = schedule(
              () => void tick(),
              pollDelayMs(runtime.state, config.pollMs),
            );
          }
        }
      };

      void tick();
    };

    if (typeof pi.registerMcpServer === "function") {
      pi.registerMcpServer("sheet", {
        url: initialConfig?.url ?? DEFAULT_URL,
        description: MCP_DESCRIPTION,
        exposure: "codemode",
      });
    }

    pi.registerCommand("sheet", {
      description:
        "Check Sheet inbox status or toggle receiving comments assigned to Pi",
      getArgumentCompletions: (prefix: string) =>
        ["status", "inbox"]
          .filter((value) => value.startsWith(prefix.trim()))
          .map((value) => ({ value, label: value })),
      handler: async (args, ctx) => {
        const [sub = "status", action] = args.trim().split(/\s+/);
        const loaded = load();
        if (!loaded.ok) {
          ctx.ui.notify(loaded.message, "error");
          return;
        }
        const config = loaded.config;

        if (sub === "inbox") {
          const on =
            action === "on" ? true : action === "off" ? false : undefined;
          if (on === undefined) {
            ctx.ui.notify("usage: /sheet inbox <on|off>", "warning");
            return;
          }
          const next: SheetConfig = { ...config, inbox: on };
          try {
            writeSheetConfig(configPath(), next);
          } catch (error) {
            ctx.ui.notify(`sheet config: ${errorMessage(error)}`, "error");
            return;
          }
          if (on) {
            startInbox(next, ctx);
          } else {
            stopInbox(ctx, false);
          }
          ctx.ui.notify(`sheet inbox ${on ? "on" : "off"}`, "info");
          return;
        }

        if (sub === "status") {
          ctx.ui.notify(statusSummary(runtime.state, config.url), "info");
          return;
        }

        ctx.ui.notify(USAGE, "warning");
      },
    });

    pi.on("tool_result", (event, ctx) => {
      const designId = designIdFromToolResult({
        toolName: event.toolName,
        input: event.input,
        content: event.content,
        isError: event.isError,
      });
      if (!designId) return;
      const loaded = load();
      if (!loaded.ok) return;
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (!sessionId) return;
      recordDesignOwner(ownerDir(), loaded.config.url, {
        designId,
        sessionId,
        ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
        recordedAt: now(),
      });
    });

    pi.on("session_start", (_event, ctx) => {
      const loaded = load();
      if (!loaded.ok) {
        ctx.ui.notify(loaded.message, "warning");
        return;
      }
      backfillOwnership(ctx, loaded.config.url);
      if (loaded.config.inbox) {
        startInbox(loaded.config, ctx);
      } else {
        stopInbox(ctx, false);
      }
    });

    pi.on("session_shutdown", (_event, ctx) => {
      stopInbox(ctx, isInboxEnabled(runtime.state));
    });
  };
}

export default createSheetExtension();
