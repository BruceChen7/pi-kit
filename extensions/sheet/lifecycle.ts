export type InboxState =
  | { phase: "disabled"; generation: number }
  | { phase: "idle"; generation: number }
  | { phase: "connecting"; generation: number }
  | { phase: "ready"; generation: number; designs: number }
  | { phase: "offline"; generation: number; error: string; failures: number };

export const MAX_BACKOFF_MS = 60_000;

export function initialInboxState(enabled: boolean): InboxState {
  return { phase: enabled ? "idle" : "disabled", generation: 0 };
}

function isActivePhase(phase: InboxState["phase"]): boolean {
  return phase === "connecting" || phase === "ready" || phase === "offline";
}

export function isCurrentRun(state: InboxState, generation: number): boolean {
  return state.generation === generation && isActivePhase(state.phase);
}

export function startInbox(state: InboxState, enabled: boolean): InboxState {
  const generation = state.generation + 1;
  return enabled
    ? { phase: "connecting", generation }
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

export function tickSucceeded(
  state: InboxState,
  generation: number,
  designs: number,
): InboxState {
  if (!isCurrentRun(state, generation)) return state;
  if (state.phase === "ready" && state.designs === designs) return state;
  return { phase: "ready", generation, designs };
}

export function tickFailed(
  state: InboxState,
  generation: number,
  error: string,
): InboxState {
  if (!isCurrentRun(state, generation)) return state;
  const failures = state.phase === "offline" ? state.failures + 1 : 1;
  return { phase: "offline", generation, error, failures };
}

export function pollDelayMs(state: InboxState, pollMs: number): number {
  if (state.phase !== "offline") return pollMs;
  return Math.min(pollMs * 2 ** Math.min(state.failures, 5), MAX_BACKOFF_MS);
}

export function describeInbox(state: InboxState): string {
  switch (state.phase) {
    case "disabled":
      return "off";
    case "idle":
      return "on · idle";
    case "connecting":
      return "on · connecting";
    case "ready":
      return `on · ${state.designs} designs`;
    case "offline":
      return `on · offline (${state.error})`;
  }
}

export function footerText(state: InboxState): string | undefined {
  switch (state.phase) {
    case "disabled":
      return undefined;
    case "idle":
      return "sheet inbox on · idle";
    case "connecting":
      return "sheet inbox on · connecting";
    case "ready":
      return `sheet inbox on · ${state.designs} designs`;
    case "offline":
      return "sheet inbox on · offline";
  }
}

export function statusSummary(state: InboxState, url: string): string {
  return `sheet ${url} · inbox ${describeInbox(state)}`;
}
