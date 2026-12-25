import { describe, expect, it } from "vitest";
import {
  describeInbox,
  footerText,
  initialInboxState,
  isCurrentRun,
  isInboxEnabled,
  leaseOf,
  pollDelayMs,
  startInbox,
  statusSummary,
  stopInbox,
  tickFailed,
  tickStandby,
  tickSucceeded,
  tickWithLease,
} from "./lifecycle.js";

const lease = { path: "/tmp/sheet-inbox.lease", token: "token-a" };

describe("inbox lifecycle transitions", () => {
  it("starts idle or disabled, then connecting with no lease on start with a new generation", () => {
    const idle = initialInboxState(true);
    expect(idle).toEqual({ phase: "idle", generation: 0 });
    expect(initialInboxState(false)).toEqual({
      phase: "disabled",
      generation: 0,
    });

    const started = startInbox(idle, true);
    expect(started).toEqual({
      phase: "connecting",
      generation: 1,
      lease: null,
    });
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

  it("moves between standby and connecting while carrying the lease handle", () => {
    const acquiring = startInbox(initialInboxState(true), true);
    const standby = tickStandby(acquiring, 1);
    expect(standby).toEqual({ phase: "standby", generation: 1 });
    expect(isCurrentRun(standby, 1)).toBe(true);
    expect(tickStandby(standby, 1)).toBe(standby);
    expect(tickStandby(standby, 0)).toBe(standby);
    expect(leaseOf(standby)).toBeNull();

    const connecting = tickWithLease(standby, 1, lease);
    expect(connecting).toEqual({ phase: "connecting", generation: 1, lease });
    expect(tickWithLease(connecting, 1, lease)).toBe(connecting);
    expect(tickWithLease(connecting, 1, { ...lease, token: "other" })).toEqual({
      phase: "connecting",
      generation: 1,
      lease: { ...lease, token: "other" },
    });
    expect(leaseOf(connecting)).toEqual(lease);
    expect(tickWithLease(standby, 0, lease)).toBe(standby);
  });

  it("moves connecting to ready and records the design count", () => {
    const connecting = tickWithLease(
      startInbox(initialInboxState(true), true),
      1,
      lease,
    );
    const ready = tickSucceeded(connecting, 1, 5);
    expect(ready).toEqual({
      phase: "ready",
      generation: 1,
      designs: 5,
      lease,
    });
    expect(isCurrentRun(ready, 1)).toBe(true);
    expect(tickSucceeded(ready, 1, 5)).toBe(ready);
    expect(leaseOf(ready)).toEqual(lease);
  });

  it("counts consecutive failures and resets after a success", () => {
    const connecting = tickWithLease(
      startInbox(initialInboxState(true), true),
      1,
      lease,
    );
    const first = tickFailed(connecting, 1, "offline");
    expect(first).toEqual({
      phase: "offline",
      generation: 1,
      error: "offline",
      failures: 1,
      lease,
    });
    const second = tickFailed(first, 1, "still offline");
    expect(second).toMatchObject({
      phase: "offline",
      failures: 2,
      error: "still offline",
      lease,
    });
    const recovered = tickSucceeded(second, 1, 2);
    expect(recovered).toEqual({
      phase: "ready",
      generation: 1,
      designs: 2,
      lease,
    });
    expect(tickFailed(recovered, 1, "down")).toMatchObject({ failures: 1 });

    const acquireFailure = tickFailed(
      startInbox(initialInboxState(true), true),
      1,
      "lease error",
    );
    expect(acquireFailure).toMatchObject({
      phase: "offline",
      failures: 1,
      lease: null,
    });
    expect(leaseOf(acquireFailure)).toBeNull();
  });

  it("ignores stale generations and inactive phases", () => {
    const acquiring = startInbox(initialInboxState(true), true);
    const stopped = stopInbox(acquiring, true);
    expect(tickSucceeded(stopped, 1, 3)).toBe(stopped);
    expect(tickFailed(stopped, 1, "late error")).toBe(stopped);
    expect(tickStandby(stopped, 1)).toBe(stopped);
    expect(tickWithLease(stopped, 1, lease)).toBe(stopped);
    expect(isCurrentRun(stopped, 2)).toBe(false);

    const idle = initialInboxState(true);
    expect(tickSucceeded(idle, 0, 3)).toBe(idle);
    expect(tickFailed(idle, 0, "boom")).toBe(idle);
  });
});

describe("inbox lifecycle rendering", () => {
  it("derives poll delay from failures with a cap", () => {
    const acquiring = startInbox(initialInboxState(true), true);
    const connecting = tickWithLease(acquiring, 1, lease);
    expect(pollDelayMs(acquiring, 3000)).toBe(3000);
    expect(pollDelayMs(connecting, 3000)).toBe(3000);
    expect(pollDelayMs(tickSucceeded(connecting, 1, 1), 3000)).toBe(3000);
    expect(pollDelayMs(tickStandby(acquiring, 1), 3000)).toBe(3000);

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

    const acquiring = startInbox(idle, true);
    expect(footerText(acquiring)).toBe("sheet inbox on · connecting");
    expect(describeInbox(acquiring)).toBe("on · connecting");

    const standby = tickStandby(acquiring, 1);
    expect(footerText(standby)).toBe("sheet inbox on · standby");
    expect(describeInbox(standby)).toBe(
      "on · standby (another Pi session is receiving)",
    );

    const connecting = tickWithLease(standby, 1, lease);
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
