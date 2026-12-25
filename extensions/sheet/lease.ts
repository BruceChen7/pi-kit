import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LEASE_TTL_MS = 5 * 60_000;
const TAKEOVER_TTL_MS = 10_000;

export type LeaseHandle = {
  path: string;
  token: string;
};

export type LeaseOwner = {
  token: string;
  pid: number;
  heartbeatAt: number;
};

export type LeaseProbe =
  | { state: "free" }
  | { state: "stale"; owner?: LeaseOwner }
  | { state: "held"; owner: LeaseOwner };

export type AcquireLeaseResult =
  | { kind: "acquired"; lease: LeaseHandle; owner: LeaseOwner }
  | { kind: "held"; owner?: LeaseOwner };

export type RenewLeaseResult = "renewed" | "lost" | "busy";

type PidCheck = (pid: number) => boolean;

type GuardOwner = {
  token: string;
  pid: number;
  at: number;
};

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function parseOwner(raw: string): LeaseOwner | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.token !== "string" || record.token === "") {
    return undefined;
  }
  if (
    typeof record.pid !== "number" ||
    !Number.isInteger(record.pid) ||
    record.pid <= 0
  ) {
    return undefined;
  }
  if (
    typeof record.heartbeatAt !== "number" ||
    !Number.isFinite(record.heartbeatAt)
  ) {
    return undefined;
  }
  return {
    token: record.token,
    pid: record.pid,
    heartbeatAt: record.heartbeatAt,
  };
}

function parseGuard(raw: string): GuardOwner | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.token !== "string" || record.token === "") {
    return undefined;
  }
  if (
    typeof record.pid !== "number" ||
    !Number.isInteger(record.pid) ||
    record.pid <= 0
  ) {
    return undefined;
  }
  if (typeof record.at !== "number" || !Number.isFinite(record.at)) {
    return undefined;
  }
  return { token: record.token, pid: record.pid, at: record.at };
}

function readFileIfExists(pathname: string): string | undefined {
  try {
    return fs.readFileSync(pathname, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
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

function writeFileAtomic(pathname: string, content: string): void {
  const temp = `${pathname}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, content, { mode: 0o600 });
    fs.renameSync(temp, pathname);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {}
    throw error;
  }
}

export function sheetUrlKey(url: string): string {
  let normalized = url.trim();
  try {
    const parsed = new URL(normalized);
    if (parsed.hostname === "localhost") parsed.hostname = "127.0.0.1";
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    normalized = `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch {}
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export function defaultLeaseDir(): string {
  return path.join(os.homedir(), ".pi", "agent");
}

export function newLeaseToken(): string {
  return randomUUID();
}

export function defaultLeasePath(leaseDir: string, url: string): string {
  return path.join(leaseDir, `sheet-inbox-${sheetUrlKey(url)}.lease`);
}

function isOwnerStale(
  owner: LeaseOwner,
  options: {
    now: number;
    ttlMs: number;
    isPidAlive?: PidCheck;
  },
): boolean {
  const alive = (options.isPidAlive ?? defaultPidAlive)(owner.pid);
  return !alive || options.now - owner.heartbeatAt > options.ttlMs;
}

export function probeLease(
  raw: string | undefined,
  options: {
    now: number;
    ttlMs: number;
    isPidAlive?: PidCheck;
  },
): LeaseProbe {
  if (raw === undefined) return { state: "free" };
  const owner = parseOwner(raw);
  if (!owner) return { state: "stale" };
  if (isOwnerStale(owner, options)) return { state: "stale", owner };
  return { state: "held", owner };
}

function tryAcquireTakeoverGuard(
  guardPath: string,
  token: string,
  options: { now: number; isPidAlive?: PidCheck },
): boolean {
  const content = `${JSON.stringify({
    token,
    pid: process.pid,
    at: options.now,
  })}\n`;
  const alive = options.isPidAlive ?? defaultPidAlive;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (createExclusiveFile(guardPath, content)) return true;
    const raw = readFileIfExists(guardPath);
    if (raw === undefined) continue;
    const owner = parseGuard(raw);
    if (
      owner &&
      alive(owner.pid) &&
      options.now - owner.at <= TAKEOVER_TTL_MS
    ) {
      return false;
    }
    try {
      fs.unlinkSync(guardPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return false;
}

function releaseTakeoverGuard(guardPath: string, token: string): void {
  try {
    const raw = readFileIfExists(guardPath);
    if (raw === undefined) return;
    const owner = parseGuard(raw);
    if (!owner || owner.token !== token) return;
    try {
      fs.unlinkSync(guardPath);
    } catch {}
  } catch {
    return;
  }
}

export function acquireLease(options: {
  path: string;
  token: string;
  now: number;
  ttlMs: number;
  pid?: number;
  isPidAlive?: PidCheck;
}): AcquireLeaseResult {
  const owner: LeaseOwner = {
    token: options.token,
    pid: options.pid ?? process.pid,
    heartbeatAt: options.now,
  };
  const lease: LeaseHandle = { path: options.path, token: options.token };
  const content = `${JSON.stringify(owner)}\n`;
  const guardPath = `${options.path}.takeover`;
  fs.mkdirSync(path.dirname(options.path), { recursive: true });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (createExclusiveFile(options.path, content)) {
      return { kind: "acquired", lease, owner };
    }
    const probe = probeLease(readFileIfExists(options.path), options);
    if (probe.state === "free") continue;
    if (probe.state === "held") {
      return { kind: "held", owner: probe.owner };
    }
    const guardToken = newLeaseToken();
    if (
      !tryAcquireTakeoverGuard(guardPath, guardToken, {
        now: options.now,
        isPidAlive: options.isPidAlive,
      })
    ) {
      return { kind: "held" };
    }
    try {
      const latest = probeLease(readFileIfExists(options.path), options);
      if (latest.state === "held") {
        return { kind: "held", owner: latest.owner };
      }
      if (latest.state === "stale") {
        try {
          fs.unlinkSync(options.path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (createExclusiveFile(options.path, content)) {
          return { kind: "acquired", lease, owner };
        }
      }
    } finally {
      releaseTakeoverGuard(guardPath, guardToken);
    }
  }

  const probe = probeLease(readFileIfExists(options.path), options);
  return probe.state === "held"
    ? { kind: "held", owner: probe.owner }
    : { kind: "held" };
}

export function renewLease(
  lease: LeaseHandle,
  options: {
    now: number;
    ttlMs: number;
    isPidAlive?: PidCheck;
  },
): RenewLeaseResult {
  const guardPath = `${lease.path}.takeover`;
  const guardToken = newLeaseToken();
  if (
    !tryAcquireTakeoverGuard(guardPath, guardToken, {
      now: options.now,
      isPidAlive: options.isPidAlive,
    })
  ) {
    return "busy";
  }
  try {
    const raw = readFileIfExists(lease.path);
    if (raw === undefined) return "lost";
    const owner = parseOwner(raw);
    if (!owner || owner.token !== lease.token) return "lost";
    if (isOwnerStale(owner, options)) return "lost";
    writeFileAtomic(
      lease.path,
      `${JSON.stringify({ ...owner, heartbeatAt: options.now })}\n`,
    );
    return "renewed";
  } finally {
    releaseTakeoverGuard(guardPath, guardToken);
  }
}

export function releaseLease(
  lease: LeaseHandle,
  options: { now: number; isPidAlive?: PidCheck },
): void {
  const guardPath = `${lease.path}.takeover`;
  const guardToken = newLeaseToken();
  try {
    if (
      !tryAcquireTakeoverGuard(guardPath, guardToken, {
        now: options.now,
        isPidAlive: options.isPidAlive,
      })
    ) {
      return;
    }
    try {
      const raw = readFileIfExists(lease.path);
      if (raw === undefined) return;
      const owner = parseOwner(raw);
      if (!owner || owner.token !== lease.token) return;
      try {
        fs.unlinkSync(lease.path);
      } catch {}
    } finally {
      releaseTakeoverGuard(guardPath, guardToken);
    }
  } catch {
    return;
  }
}
