import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLIENT_TIMEOUT_MS = 90_000;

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

function isExecutable(target: string): boolean {
  try {
    fs.accessSync(target, fs.constants.X_OK);
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function resolveClientBin(
  env: Record<string, string | undefined>,
  home: string,
): string | null {
  const serverBin = env.PI_EMBED_SERVER_BIN?.trim();
  const candidates = [
    env.PI_MEMORY_WORKER_BIN?.trim(),
    serverBin ? path.join(path.dirname(serverBin), "memory-worker") : "",
    path.join(home, ".local/lib/pi-agent/server/current/bin/memory-worker"),
    path.join(home, "work/pi-clients/server/embed/zig-out/bin/memory-worker"),
  ];
  for (const candidate of candidates) {
    if (candidate && isExecutable(candidate)) return candidate;
  }
  return null;
}

type WireResponse = {
  id?: unknown;
  ok?: unknown;
  result?: unknown;
  code?: unknown;
  message?: unknown;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export function createSidecarRpc(options: RpcOptions = {}): MemoryRpc {
  const env = options.env ?? process.env;
  const home = options.homedir ?? os.homedir();
  let child: ChildProcess | null = null;
  let buffer = "";
  let nextId = 1;
  const pending = new Map<number, Pending>();

  const failPending = (error: Error): void => {
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
    setChildRef(false);
  };

  const restartChild = (): void => {
    const current = child;
    child = null;
    if (current && current.exitCode === null) current.kill("SIGTERM");
    failPending(
      new MemoryRpcError(
        "unavailable",
        "memory sidecar unavailable: client closed",
      ),
    );
  };

  const setChildRef = (active: boolean): void => {
    if (!child) return;
    if (active) child.ref();
    else child.unref();
    for (const stream of [child.stdin, child.stdout]) {
      const handle = stream as unknown as {
        ref?: () => void;
        unref?: () => void;
      };
      if (active) handle?.ref?.();
      else handle?.unref?.();
    }
  };

  const ensureChild = (): ChildProcess => {
    if (child && child.exitCode === null && !child.killed) return child;
    const bin = resolveClientBin(env, home);
    if (!bin) throw new Error("memory-worker binary not found");
    const spawned = spawn(bin, ["client"], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, ...env, HOME: home },
    });
    child = spawned;
    buffer = "";
    spawned.stdout?.setEncoding("utf8");
    spawned.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let response: WireResponse;
        try {
          response = JSON.parse(line) as WireResponse;
        } catch {
          failPending(
            new MemoryRpcError(
              "internal",
              "memory-worker client returned invalid JSON",
            ),
          );
          break;
        }
        if (typeof response.id !== "number") continue;
        const item = pending.get(response.id);
        if (!item) continue;
        clearTimeout(item.timer);
        pending.delete(response.id);
        if (pending.size === 0) setChildRef(false);
        if (response.ok === true) {
          item.resolve(response.result);
        } else {
          const code =
            typeof response.code === "string" ? response.code : "internal";
          const message =
            typeof response.message === "string"
              ? response.message
              : "memory RPC failed";
          item.reject(new MemoryRpcError(code, message));
        }
      }
    });
    spawned.stdin?.on("error", () => {});
    spawned.on("error", (error) => {
      if (child === spawned) child = null;
      failPending(
        new MemoryRpcError(
          "unavailable",
          `memory sidecar unavailable: ${error.message}`,
        ),
      );
    });
    spawned.on("exit", () => {
      if (child === spawned) child = null;
      failPending(
        new MemoryRpcError(
          "unavailable",
          "memory sidecar unavailable: client exited",
        ),
      );
    });
    setChildRef(false);
    return spawned;
  };

  const call = async <T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> => {
    let active: ChildProcess;
    try {
      active = ensureChild();
    } catch (error) {
      throw new MemoryRpcError(
        "unavailable",
        `memory sidecar unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const id = nextId;
    nextId += 1;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new MemoryRpcError("unavailable", "memory sidecar request timed out"),
        );
        restartChild();
      }, CLIENT_TIMEOUT_MS);
      pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      setChildRef(true);
      active.stdin?.write(
        `${JSON.stringify({ id, method, params })}\n`,
        (error) => {
          if (!error) return;
          const item = pending.get(id);
          if (!item) return;
          clearTimeout(item.timer);
          pending.delete(id);
          if (pending.size === 0) setChildRef(false);
          reject(
            new MemoryRpcError(
              "unavailable",
              `memory sidecar unavailable: ${error.message}`,
            ),
          );
        },
      );
    });
  };

  return { call, close: restartChild };
}
