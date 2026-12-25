import type { LeaseHandle } from "./lease.js";

export type InboxState =
  | { phase: "disabled"; generation: number }
  | { phase: "idle"; generation: number }
  | { phase: "standby"; generation: number }
  | { phase: "connecting"; generation: number; lease: LeaseHandle | null }
  | {
      phase: "ready";
      generation: number;
      designs: number;
      lease: LeaseHandle | null;
    }
  | {
      phase: "offline";
      generation: number;
      error: string;
      failures: number;
      lease: LeaseHandle | null;
    };

export const MAX_BACKOFF_MS = 60_000;

export function initialInboxState(enabled: boolean): InboxState {
  return { phase: enabled ? "idle" : "disabled", generation: 0 };
}

function isActivePhase(phase: InboxState["phase"]): boolean {
  return phase !== "disabled" && phase !== "idle";
}

export function isCurrentRun(state: InboxState, generation: number): boolean {
  return state.generation === generation && isActivePhase(state.phase);
}

export function leaseOf(state: InboxState): LeaseHandle | null {
  switch (state.phase) {
    case "connecting":
    case "ready":
    case "offline":
      return state.lease;
    default:
      return null;
  }
}

export function startInbox(state: InboxState, enabled: boolean): InboxState {
  const generation = state.generation + 1;
  return enabled
    ? { phase: "connecting", generation, lease: null }
    : { phase: "disabled", generation };
}

export function stopInbox(state: InboxState, enabled: boolean): InboxState {
  return {
    phase: enabled ? "idle" : "disabled",
    generation: state.generation + 1,
  };
}

export function isInboxEnabled(state: InboxState): boolean {
  return state.phase !== "disabled";
}

export function tickStandby(state: InboxState, generation: number): InboxState {
  if (!isCurrentRun(state, generation)) return state;
  if (state.phase === "standby") return state;
  return { phase: "standby", generation };
}

export function tickWithLease(
  state: InboxState,
  generation: number,
  lease: LeaseHandle | null,
): InboxState {
  if (!isCurrentRun(state, generation)) return state;
  if (state.phase === "standby") {
    return lease ? { phase: "connecting", generation, lease } : state;
  }
  if (state.phase === "disabled" || state.phase === "idle") return state;
  if (
    state.lease?.path === lease?.path &&
    state.lease?.token === lease?.token
  ) {
    return state;
  }
  return { ...state, lease };
}

export function tickSucceeded(
  state: InboxState,
  generation: number,
  designs: number,
): InboxState {
  if (!isCurrentRun(state, generation)) return state;
  if (state.phase === "standby") {
    if (designs === 0) return state;
    return { phase: "ready", generation, designs, lease: null };
  }
  const lease = leaseOf(state);
  if (state.phase === "ready" && state.designs === designs) return state;
  return { phase: "ready", generation, designs, lease };
}

export function tickFailed(
  state: InboxState,
  generation: number,
  error: string,
): InboxState {
  if (!isCurrentRun(state, generation)) return state;
  const failures = state.phase === "offline" ? state.failures + 1 : 1;
  return {
    phase: "offline",
    generation,
    error,
    failures,
    lease: leaseOf(state),
  };
}

export function pollDelayMs(state: InboxState, pollMs: number): number {
  if (state.phase !== "offline") return pollMs;
  return Math.min(pollMs * 2 ** Math.min(state.failures, 5), MAX_BACKOFF_MS);
}

function inboxView(state: InboxState): {
  footer?: string;
  describe: string;
} {
  switch (state.phase) {
    case "disabled":
      return { describe: "off" };
    case "idle":
      return {
        footer: "sheet inbox on · idle",
        describe: "on · idle",
      };
    case "standby":
      return {
        footer: "sheet inbox on · standby",
        describe: "on · standby (another Pi session is receiving)",
      };
    case "connecting":
      return {
        footer: "sheet inbox on · connecting",
        describe: "on · connecting",
      };
    case "ready":
      return {
        footer: `sheet inbox on · ${state.designs} designs`,
        describe: `on · ${state.designs} designs`,
      };
    case "offline":
      return {
        footer: "sheet inbox on · offline",
        describe: `on · offline (${state.error})`,
      };
  }
}

export function describeInbox(state: InboxState): string {
  return inboxView(state).describe;
}

export function footerText(state: InboxState): string | undefined {
  return inboxView(state).footer;
}

export function statusSummary(state: InboxState, url: string): string {
  return `sheet ${url} · inbox ${describeInbox(state)}`;
}
