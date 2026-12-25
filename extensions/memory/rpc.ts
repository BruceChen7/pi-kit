import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const E5_MODEL_ID = "Xenova/multilingual-e5-small";
const CLIENT_CALL_TIMEOUT_MS = 30_000;
const CLIENT_BUSY_BUDGET_MS = 35_000;
const HEALTH_TIMEOUT_MS = 1_500;
const DEFAULT_START_TIMEOUT_MS = 20_000;
const DEFAULT_IDLE_MINUTES = 30;
const DISCOVERY_POLL_MS = 100;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export type MemoryRpc = {
  call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  close?: () => void;
};

export class MemoryRpcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MemoryRpcError";
    this.code = code;
  }
}

type RpcOptions = {
  env?: Record<string, string | undefined>;
  homedir?: string;
};

type SidecarInfo = {
  pid: number;
  socketPath: string;
  token: string;
  modelId: string;
  dim: number;
  modelRoot: string;
  startedAt: string;
};

type HttpResponse = {
  status: number;
  body: Buffer;
};

function isExecutable(target: string | undefined): target is string {
  if (!target || target.trim() === "") return false;
  try {
    fs.accessSync(target, fs.constants.X_OK);
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function firstExecutable(candidates: Array<string | undefined>): string | null {
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function resolveServerBin(
  env: Record<string, string | undefined>,
  home: string,
): string | null {
  const memoryWorkerBin = env.PI_MEMORY_WORKER_BIN?.trim();
  return firstExecutable([
    env.PI_EMBED_SERVER_BIN?.trim(),
    memoryWorkerBin
      ? path.join(path.dirname(memoryWorkerBin), "embed")
      : undefined,
    path.join(home, ".local/lib/pi-agent/server/current/bin/embed"),
    path.join(home, "work/pi-clients/server/embed/zig-out/bin/embed"),
  ]);
}

function resolveEmbedWorkerBin(
  env: Record<string, string | undefined>,
  home: string,
  serverBin: string,
): string | null {
  return firstExecutable([
    env.PI_EMBED_WORKER_BIN?.trim(),
    path.join(path.dirname(serverBin), "embed-worker"),
    path.join(
      home,
      "work/pi-clients/server/embed/worker/target/release/embed-worker",
    ),
  ]);
}

function resolveMemoryWorkerBin(
  env: Record<string, string | undefined>,
  home: string,
  serverBin: string,
): string | null {
  return firstExecutable([
    env.PI_MEMORY_WORKER_BIN?.trim(),
    path.join(path.dirname(serverBin), "memory-worker"),
    path.join(home, ".local/lib/pi-agent/server/current/bin/memory-worker"),
    path.join(home, "work/pi-clients/server/embed/zig-out/bin/memory-worker"),
  ]);
}

function clientMemoryDir(
  env: Record<string, string | undefined>,
  home: string,
): string {
  return env.PI_MEMORY_DIR?.trim() || path.join(home, ".pi", "agent", "memory");
}

function clientModelDir(
  env: Record<string, string | undefined>,
  home: string,
): string {
  const root =
    env.PI_MEMORY_MODEL_DIR?.trim() ||
    path.join(clientMemoryDir(env, home), "models");
  return path.join(root, E5_MODEL_ID);
}

function clientRunDir(
  env: Record<string, string | undefined>,
  home: string,
): string {
  return (
    env.PI_MEMORY_RUN_DIR?.trim() ||
    path.join(clientMemoryDir(env, home), "run")
  );
}

function sidecarKey(modelDir: string): string {
  return crypto
    .createHash("sha256")
    .update(path.resolve(modelDir))
    .digest("hex")
    .slice(0, 10);
}

function infoPathFor(runDir: string, modelDir: string): string {
  return path.join(runDir, `embed-server-${sidecarKey(modelDir)}.json`);
}

function socketPathFor(runDir: string, modelDir: string): string {
  return path.join(runDir, `embed-server-${sidecarKey(modelDir)}.sock`);
}

function startupTimeoutMs(env: Record<string, string | undefined>): number {
  const raw = env.PI_MEMORY_EMBED_SERVER_START_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_START_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) return DEFAULT_START_TIMEOUT_MS;
  return value;
}

function clientIdleMinutes(env: Record<string, string | undefined>): number {
  const raw = env.PI_MEMORY_EMBED_SERVER_IDLE_MINUTES?.trim();
  if (!raw) return DEFAULT_IDLE_MINUTES;
  switch (raw.toLowerCase()) {
    case "0":
    case "off":
    case "false":
      return 0;
    default: {
      const value = Number(raw);
      if (!Number.isInteger(value) || value <= 0) return DEFAULT_IDLE_MINUTES;
      return value;
    }
  }
}

function readSidecarInfo(infoPath: string): SidecarInfo | null {
  let raw: string;
  try {
    raw = fs.readFileSync(infoPath, "utf8");
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const info = value as Record<string, unknown>;
  if (
    typeof info.pid !== "number" ||
    info.pid <= 0 ||
    typeof info.socketPath !== "string" ||
    info.socketPath === "" ||
    typeof info.token !== "string" ||
    info.token === "" ||
    typeof info.modelId !== "string" ||
    info.modelId === "" ||
    typeof info.dim !== "number" ||
    info.dim <= 0 ||
    typeof info.modelRoot !== "string" ||
    info.modelRoot === "" ||
    typeof info.startedAt !== "string" ||
    info.startedAt === ""
  ) {
    return null;
  }
  return {
    pid: info.pid,
    socketPath: info.socketPath,
    token: info.token,
    modelId: info.modelId,
    dim: info.dim,
    modelRoot: info.modelRoot,
    startedAt: info.startedAt,
  };
}

function infoMatches(
  info: SidecarInfo,
  modelDir: string,
  socketPath: string,
): boolean {
  return (
    path.resolve(info.modelRoot) === path.resolve(modelDir) &&
    info.socketPath === socketPath &&
    info.modelId === E5_MODEL_ID
  );
}

function unixHttp(
  socketPath: string,
  method: string,
  requestPath: string,
  token: string,
  body: string | null,
  timeoutMs: number,
): Promise<HttpResponse> {
  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, response?: HttpResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(response as HttpResponse);
    };
    const headers: Record<string, string> = { Host: "embed" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(body));
    }
    const req = http.request(
      { socketPath, path: requestPath, method, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            res.destroy(new Error("memory sidecar response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          finish(null, {
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", (error) => finish(error));
        res.on("aborted", () =>
          finish(new Error("memory sidecar response aborted")),
        );
      },
    );
    const timer = setTimeout(() => {
      const error = new Error("memory sidecar request timed out");
      req.destroy(error);
      finish(error);
    }, timeoutMs);
    req.on("error", (error) => finish(error));
    if (body !== null) req.write(body);
    req.end();
  });
}

async function isSidecarReady(info: SidecarInfo): Promise<boolean> {
  try {
    const response = await unixHttp(
      info.socketPath,
      "GET",
      "/health",
      info.token,
      null,
      HEALTH_TIMEOUT_MS,
    );
    if (response.status !== 200) return false;
    const payload = JSON.parse(response.body.toString("utf8")) as {
      ok?: unknown;
      pid?: unknown;
    };
    return payload.ok === true && payload.pid === info.pid;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function removeStaleLock(lockPath: string, limitMs: number): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return;
  }
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs <= limitMs) return;
  let ownerAlive = false;
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
      pid?: unknown;
    };
    if (typeof raw.pid === "number") ownerAlive = processAlive(raw.pid);
  } catch {}
  if (ageMs > limitMs && !ownerAlive) {
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  }
}

function clientToken(): string {
  return crypto.randomBytes(24).toString("hex");
}

class SidecarClient {
  private readonly env: Record<string, string | undefined>;
  private readonly home: string;
  private cached: SidecarInfo | null = null;

  constructor(options: RpcOptions = {}) {
    this.env = options.env ?? process.env;
    this.home = options.homedir ?? os.homedir();
  }

  close(): void {
    this.cached = null;
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    let refreshUsed = false;
    let active: SidecarInfo | null = null;
    let busySince = 0;
    let busyAttempts = 0;
    while (true) {
      if (!active) {
        try {
          active = await this.ensureInfo();
        } catch (error) {
          throw new MemoryRpcError(
            "unavailable",
            `memory sidecar unavailable: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      let status = 0;
      let raw: Buffer;
      try {
        const body = JSON.stringify({ method, params: params ?? {} });
        const response = await unixHttp(
          active.socketPath,
          "POST",
          "/memory",
          active.token,
          body,
          CLIENT_CALL_TIMEOUT_MS,
        );
        status = response.status;
        raw = response.body;
      } catch (error) {
        this.cached = null;
        active = null;
        if (!refreshUsed) {
          refreshUsed = true;
          continue;
        }
        throw new MemoryRpcError(
          "unavailable",
          `memory sidecar unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      let envelope: Record<string, unknown>;
      try {
        const parsed = JSON.parse(raw.toString("utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("not an object");
        }
        envelope = parsed as Record<string, unknown>;
      } catch {
        throw new MemoryRpcError(
          "internal",
          `memory sidecar returned invalid JSON (HTTP ${status})`,
        );
      }

      if (status === 503 && envelope.code === "busy") {
        const now = Date.now();
        if (busySince === 0) busySince = now;
        busyAttempts += 1;
        if (now - busySince < CLIENT_BUSY_BUDGET_MS) {
          await sleep(Math.min(25, 5 + busyAttempts));
          continue;
        }
        const message =
          typeof envelope.message === "string"
            ? envelope.message
            : "memory busy";
        throw new MemoryRpcError("busy", message);
      }
      if (status === 403) {
        this.cached = null;
        active = null;
        if (!refreshUsed) {
          refreshUsed = true;
          continue;
        }
        throw new MemoryRpcError(
          "unavailable",
          "memory sidecar rejected the token",
        );
      }
      if (envelope.ok === true) {
        return (envelope.result === undefined ? null : envelope.result) as T;
      }
      const code =
        typeof envelope.code === "string" && envelope.code !== ""
          ? envelope.code
          : "internal";
      const message =
        typeof envelope.message === "string"
          ? envelope.message
          : "memory RPC failed";
      if (code === "unavailable" && !refreshUsed && status === 503) {
        this.cached = null;
        active = null;
        refreshUsed = true;
        continue;
      }
      throw new MemoryRpcError(code, message);
    }
  }

  private async ensureInfo(): Promise<SidecarInfo> {
    if (this.cached) return this.cached;
    const modelDir = clientModelDir(this.env, this.home);
    const runDir = clientRunDir(this.env, this.home);
    const infoPath = infoPathFor(runDir, modelDir);
    const socketPath = socketPathFor(runDir, modelDir);

    const existing = readSidecarInfo(infoPath);
    if (
      existing &&
      infoMatches(existing, modelDir, socketPath) &&
      (await isSidecarReady(existing))
    ) {
      this.cached = existing;
      return existing;
    }
    if (existing) {
      const current = readSidecarInfo(infoPath);
      if (current && current.token === existing.token) {
        try {
          fs.unlinkSync(infoPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }

    const serverBin = resolveServerBin(this.env, this.home);
    if (!serverBin) throw new Error("embed binary not found");
    const workerBin = resolveEmbedWorkerBin(this.env, this.home, serverBin);
    const memoryWorkerBin = resolveMemoryWorkerBin(
      this.env,
      this.home,
      serverBin,
    );
    const timeoutMs = startupTimeoutMs(this.env);
    const idleMinutes = clientIdleMinutes(this.env);
    const lockPath = `${infoPath}.lock`;
    const token = clientToken();
    const deadline = Date.now() + timeoutMs;
    let lockOwned = false;
    let spawned = false;
    let childExited = false;

    try {
      while (true) {
        const info = readSidecarInfo(infoPath);
        if (
          info &&
          infoMatches(info, modelDir, socketPath) &&
          (await isSidecarReady(info))
        ) {
          this.cached = info;
          return info;
        }
        if (lockOwned && childExited) break;
        if (Date.now() >= deadline) break;
        if (!lockOwned && !spawned) {
          fs.mkdirSync(runDir, { recursive: true, mode: 0o755 });
          try {
            const fd = fs.openSync(lockPath, "wx", 0o600);
            fs.writeFileSync(
              fd,
              JSON.stringify({ pid: process.pid, at: Date.now() }),
            );
            fs.closeSync(fd);
            lockOwned = true;
            const overrides: Record<string, string> = {
              PI_EMBED_SERVER_MODEL_ROOT: modelDir,
              PI_EMBED_SERVER_INFO_PATH: infoPath,
              PI_EMBED_SERVER_SOCKET_PATH: socketPath,
              PI_EMBED_SERVER_TOKEN: token,
              PI_EMBED_SERVER_IDLE_MINUTES: String(idleMinutes),
            };
            if (workerBin) overrides.PI_EMBED_WORKER_BIN = workerBin;
            if (memoryWorkerBin)
              overrides.PI_MEMORY_WORKER_BIN = memoryWorkerBin;
            try {
              const child: ChildProcess = spawn(serverBin, [], {
                detached: true,
                stdio: "ignore",
                env: {
                  ...process.env,
                  ...this.env,
                  HOME: this.home,
                  ...overrides,
                },
              });
              child.once("error", () => {
                childExited = true;
              });
              child.once("exit", () => {
                childExited = true;
              });
              child.unref();
            } catch {
              childExited = true;
            }
            spawned = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            removeStaleLock(lockPath, timeoutMs + 5000);
          }
        }
        await sleep(DISCOVERY_POLL_MS);
      }
    } finally {
      if (lockOwned) {
        try {
          fs.unlinkSync(lockPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            console.error(
              `memory-worker: release lock failed: ${(error as Error).message}`,
            );
          }
        }
      }
    }
    throw new Error("memory sidecar did not become ready");
  }
}

export function createSidecarRpc(options: RpcOptions = {}): MemoryRpc {
  const client = new SidecarClient(options);
  return {
    call: <T = unknown>(method: string, params: Record<string, unknown> = {}) =>
      client.call<T>(method, params),
    close: () => client.close(),
  };
}
