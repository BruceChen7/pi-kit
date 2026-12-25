import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireLease,
  defaultLeasePath,
  probeLease,
  releaseLease,
  renewLease,
} from "./lease.js";

const tempDirs: string[] = [];

function tempLeasePath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheet-lease-"));
  tempDirs.push(dir);
  return path.join(dir, "sheet-inbox.lease");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeRawLease(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
}

function acquiredLease(file: string, now = 1_000) {
  const result = acquireLease({
    path: file,
    token: "token-a",
    now,
    ttlMs: 5_000,
    pid: process.pid,
  });
  if (result.kind !== "acquired") throw new Error("expected acquired lease");
  return result;
}

describe("sheet inbox lease", () => {
  it("acquires atomically, renews, and releases only its own token", () => {
    const file = tempLeasePath();
    const acquired = acquiredLease(file);
    expect(acquired).toEqual({
      kind: "acquired",
      lease: { path: file, token: "token-a" },
      owner: { token: "token-a", pid: process.pid, heartbeatAt: 1_000 },
    });
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);

    expect(
      renewLease(
        { path: file, token: "token-b" },
        { now: 2_000, ttlMs: 5_000 },
      ),
    ).toBe("lost");
    expect(renewLease(acquired.lease, { now: 2_000, ttlMs: 5_000 })).toBe(
      "renewed",
    );
    expect(
      probeLease(fs.readFileSync(file, "utf8"), {
        now: 2_000,
        ttlMs: 5_000,
        isPidAlive: () => true,
      }),
    ).toMatchObject({
      state: "held",
      owner: { token: "token-a", heartbeatAt: 2_000 },
    });

    releaseLease({ path: file, token: "token-b" }, { now: 2_000 });
    expect(fs.existsSync(file)).toBe(true);
    releaseLease(acquired.lease, { now: 2_000 });
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  it("skips release while another process holds the takeover guard", () => {
    const file = tempLeasePath();
    const acquired = acquiredLease(file);
    writeRawLease(`${file}.takeover`, {
      token: "other-guard",
      pid: process.pid,
      at: 1_000,
    });
    releaseLease(acquired.lease, { now: 1_000 });
    expect(fs.existsSync(file)).toBe(true);
  });

  it("reports busy from renew while a takeover guard is held", () => {
    const file = tempLeasePath();
    const acquired = acquiredLease(file);
    writeRawLease(`${file}.takeover`, {
      token: "other-guard",
      pid: 111,
      at: 2_000,
    });
    expect(
      renewLease(acquired.lease, {
        now: 2_000,
        ttlMs: 5_000,
        isPidAlive: (pid) => pid === 111,
      }),
    ).toBe("busy");
    expect(
      probeLease(fs.readFileSync(file, "utf8"), {
        now: 2_000,
        ttlMs: 5_000,
        isPidAlive: () => true,
      }),
    ).toMatchObject({ owner: { heartbeatAt: 1_000 } });

    fs.unlinkSync(`${file}.takeover`);
    expect(renewLease(acquired.lease, { now: 2_000, ttlMs: 5_000 })).toBe(
      "renewed",
    );
  });

  it("reports held while a live lease is fresh", () => {
    const file = tempLeasePath();
    writeRawLease(file, {
      token: "leader",
      pid: 111,
      heartbeatAt: 1_000,
    });
    const result = acquireLease({
      path: file,
      token: "other",
      now: 2_000,
      ttlMs: 5_000,
      pid: 222,
      isPidAlive: (pid) => pid === 111,
    });
    expect(result).toEqual({
      kind: "held",
      owner: { token: "leader", pid: 111, heartbeatAt: 1_000 },
    });
  });

  it("takes over stale leases from dead processes, expired heartbeats and stale guards", () => {
    const dead = tempLeasePath();
    writeRawLease(dead, {
      token: "dead",
      pid: 999,
      heartbeatAt: 1_000,
    });
    expect(
      acquireLease({
        path: dead,
        token: "next",
        now: 2_000,
        ttlMs: 5_000,
        pid: 222,
        isPidAlive: (pid) => pid !== 999,
      }),
    ).toMatchObject({ kind: "acquired", owner: { token: "next" } });

    const expired = tempLeasePath();
    writeRawLease(expired, {
      token: "old",
      pid: 111,
      heartbeatAt: 1_000,
    });
    expect(
      acquireLease({
        path: expired,
        token: "next",
        now: 7_001,
        ttlMs: 5_000,
        pid: 222,
        isPidAlive: () => true,
      }),
    ).toMatchObject({ kind: "acquired", owner: { token: "next" } });

    const staleGuard = tempLeasePath();
    writeRawLease(staleGuard, {
      token: "dead",
      pid: 999,
      heartbeatAt: 1_000,
    });
    writeRawLease(`${staleGuard}.takeover`, {
      token: "crashed-guard",
      pid: 888,
      at: 1_000,
    });
    expect(
      acquireLease({
        path: staleGuard,
        token: "next",
        now: 2_000,
        ttlMs: 5_000,
        pid: 222,
        isPidAlive: (pid) => pid !== 999 && pid !== 888,
      }),
    ).toMatchObject({ kind: "acquired", owner: { token: "next" } });
    expect(fs.existsSync(`${staleGuard}.takeover`)).toBe(false);
  });

  it("refuses to renew an expired lease instead of resurrecting it", () => {
    const file = tempLeasePath();
    const acquired = acquiredLease(file);
    expect(renewLease(acquired.lease, { now: 6_001, ttlMs: 5_000 })).toBe(
      "lost",
    );
    expect(
      probeLease(fs.readFileSync(file, "utf8"), {
        now: 6_001,
        ttlMs: 5_000,
        isPidAlive: () => true,
      }),
    ).toMatchObject({ state: "stale", owner: { heartbeatAt: 1_000 } });
  });

  it("replaces a corrupt lease file", () => {
    const file = tempLeasePath();
    fs.writeFileSync(file, "{ not a lease");
    expect(
      acquireLease({
        path: file,
        token: "next",
        now: 2_000,
        ttlMs: 5_000,
        pid: 222,
      }),
    ).toMatchObject({ kind: "acquired", owner: { token: "next" } });
  });

  it("keys lease files by normalized Sheet url in the lease directory", () => {
    const dir = path.dirname(tempLeasePath());
    const prod = defaultLeasePath(dir, "http://127.0.0.1:4100/mcp");
    const dev = defaultLeasePath(dir, "http://127.0.0.1:4101/mcp");
    expect(prod.endsWith(".lease")).toBe(true);
    expect(prod).not.toBe(dev);
    expect(dev).toBe(defaultLeasePath(dir, "http://127.0.0.1:4101/mcp"));
    expect(prod).toBe(defaultLeasePath(dir, "http://localhost:4100/mcp"));
    expect(prod).toBe(defaultLeasePath(dir, "http://127.0.0.1:4100/mcp/"));
    expect(prod).toBe(
      defaultLeasePath(dir, "http://127.0.0.1:4100/mcp?mode=code"),
    );
    expect(path.dirname(prod)).toBe(dir);
  });
});
