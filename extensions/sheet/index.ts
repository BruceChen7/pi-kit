import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSheetClient } from "./client.js";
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
  footerText,
  type InboxState,
  initialInboxState,
  isCurrentRun,
  isInboxEnabled,
  pollDelayMs,
  startInbox as startInboxState,
  statusSummary,
  stopInbox as stopInboxState,
  tickFailed,
  tickSucceeded,
} from "./lifecycle.js";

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
};

export type SheetExtensionOptions = {
  configPath?: () => string;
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

    const stopInbox = (ctx: ShellContext, enabled: boolean): void => {
      cancelTimer();
      transition(stopInboxState(runtime.state, enabled), ctx);
    };

    const startInbox = (config: SheetConfig, ctx: ShellContext): void => {
      cancelTimer();
      transition(startInboxState(runtime.state, config.inbox), ctx);
      const generation = runtime.state.generation;
      if (runtime.state.phase !== "connecting") return;

      const client = createSheetClient({
        url: config.url,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      const seen = new Map<string, string>();

      const send = (message: string, busy: boolean): void => {
        if (!busy && typeof ctx.isIdle === "function" && ctx.isIdle()) {
          pi.sendUserMessage(message);
        } else {
          pi.sendUserMessage(message, { deliverAs: "followUp" });
        }
      };

      const tick = async (): Promise<void> => {
        if (!isCurrentRun(runtime.state, generation)) return;
        try {
          const designs = await client.listDesigns();
          if (!isCurrentRun(runtime.state, generation)) return;
          let sent = false;
          for (const design of designs) {
            if (!isCurrentRun(runtime.state, generation)) return;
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
            send(message, sent);
            sent = true;
            recordNotified(seen, fresh);
          }
          transition(
            tickSucceeded(runtime.state, generation, designs.length),
            ctx,
          );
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

    pi.on("session_start", (_event, ctx) => {
      const loaded = load();
      if (!loaded.ok) {
        ctx.ui.notify(loaded.message, "warning");
        return;
      }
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
