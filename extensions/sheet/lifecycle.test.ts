import { describe, expect, it } from "vitest";
import {
  describeInbox,
  footerText,
  initialInboxState,
  isCurrentRun,
  isInboxEnabled,
  pollDelayMs,
  startInbox,
  statusSummary,
  stopInbox,
  tickFailed,
  tickSucceeded,
} from "./lifecycle.js";

describe("inbox lifecycle transitions", () => {
  it("starts idle or disabled, then connecting on start with a new generation", () => {
    const idle = initialInboxState(true);
    expect(idle).toEqual({ phase: "idle", generation: 0 });
    expect(initialInboxState(false)).toEqual({
      phase: "disabled",
      generation: 0,
    });

    const started = startInbox(idle, true);
    expect(started).toEqual({ phase: "connecting", generation: 1 });
    expect(isCurrentRun(started, 1)).toBe(true);
    expect(isCurrentRun(started, 0)).toBe(false);
    expect(isCurrentRun(idle, 0)).toBe(false);
    expect(startInbox(idle, false)).toEqual({
      phase: "disabled",
      generation: 1,
    });
  });

  it("stops to idle when enabled and to disabled when off", () => {
    const running = startInbox(initialInboxState(true), true);
    expect(stopInbox(running, true)).toEqual({ phase: "idle", generation: 2 });
    expect(stopInbox(running, false)).toEqual({
      phase: "disabled",
      generation: 2,
    });
    expect(stopInbox({ phase: "disabled", generation: 4 }, false)).toEqual({
      phase: "disabled",
      generation: 5,
    });
    expect(isInboxEnabled(running)).toBe(true);
    expect(isInboxEnabled(initialInboxState(false))).toBe(false);
  });

  it("moves connecting to ready and records the design count", () => {
    const connecting = startInbox(initialInboxState(true), true);
    const ready = tickSucceeded(connecting, 1, 5);
    expect(ready).toEqual({ phase: "ready", generation: 1, designs: 5 });
    expect(isCurrentRun(ready, 1)).toBe(true);
    expect(tickSucceeded(ready, 1, 5)).toBe(ready);
  });

  it("counts consecutive failures and resets after a success", () => {
    const connecting = startInbox(initialInboxState(true), true);
    const first = tickFailed(connecting, 1, "offline");
    expect(first).toEqual({
      phase: "offline",
      generation: 1,
      error: "offline",
      failures: 1,
    });
    const second = tickFailed(first, 1, "still offline");
    expect(second).toMatchObject({ failures: 2, error: "still offline" });
    const recovered = tickSucceeded(second, 1, 2);
    expect(recovered).toEqual({ phase: "ready", generation: 1, designs: 2 });
    expect(tickFailed(recovered, 1, "down")).toMatchObject({ failures: 1 });
  });

  it("ignores stale generations and inactive phases", () => {
    const connecting = startInbox(initialInboxState(true), true);
    const stopped = stopInbox(connecting, true);
    expect(tickSucceeded(stopped, 1, 3)).toBe(stopped);
    expect(tickFailed(stopped, 1, "late error")).toBe(stopped);
    expect(isCurrentRun(stopped, 2)).toBe(false);

    const idle = initialInboxState(true);
    expect(tickSucceeded(idle, 0, 3)).toBe(idle);
    expect(tickFailed(idle, 0, "boom")).toBe(idle);
  });
});

describe("inbox lifecycle rendering", () => {
  it("derives poll delay from failures with a cap", () => {
    const connecting = startInbox(initialInboxState(true), true);
    expect(pollDelayMs(connecting, 3000)).toBe(3000);
    expect(pollDelayMs(tickSucceeded(connecting, 1, 1), 3000)).toBe(3000);

    let state = tickFailed(connecting, 1, "off");
    expect(pollDelayMs(state, 3000)).toBe(6000);
    state = tickFailed(state, 1, "off");
    expect(pollDelayMs(state, 3000)).toBe(12000);
    for (let i = 0; i < 3; i += 1) state = tickFailed(state, 1, "off");
    expect(pollDelayMs(state, 3000)).toBe(60000);
    state = tickFailed(state, 1, "off");
    expect(pollDelayMs(state, 3000)).toBe(60000);
  });

  it("renders footer and status text for every phase", () => {
    const disabled = initialInboxState(false);
    expect(footerText(disabled)).toBeUndefined();
    expect(describeInbox(disabled)).toBe("off");
    expect(statusSummary(disabled, "http://127.0.0.1:4100/mcp")).toBe(
      "sheet http://127.0.0.1:4100/mcp · inbox off",
    );

    const idle = initialInboxState(true);
    expect(footerText(idle)).toBe("sheet inbox on · idle");
    expect(describeInbox(idle)).toBe("on · idle");

    const connecting = startInbox(idle, true);
    expect(footerText(connecting)).toBe("sheet inbox on · connecting");
    expect(describeInbox(connecting)).toBe("on · connecting");

    const ready = tickSucceeded(connecting, 1, 4);
    expect(footerText(ready)).toBe("sheet inbox on · 4 designs");
    expect(statusSummary(ready, "u")).toBe("sheet u · inbox on · 4 designs");

    const offline = tickFailed(connecting, 1, "Sheet is not reachable");
    expect(footerText(offline)).toBe("sheet inbox on · offline");
    expect(describeInbox(offline)).toBe(
      "on · offline (Sheet is not reachable)",
    );
    expect(statusSummary(offline, "u")).toBe(
      "sheet u · inbox on · offline (Sheet is not reachable)",
    );
  });
});
