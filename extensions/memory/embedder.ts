import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  normalizeVector,
  resolveEmbedderModelRoot,
  resolveMemoryDir,
} from "./core.ts";

export const E5_MODEL_ID = "Xenova/multilingual-e5-small";
export const E5_EMBED_DIM = 384;
export const E5_REQUIRED_FILES = [
  "config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "special_tokens_map.json",
  "onnx/model_quantized.onnx",
] as const;

export type TextEmbedder = {
  modelId: string;
  dim: number;
  embed(texts: string[]): Promise<Float32Array[]>;
};

export function e5ModelDir(modelRoot: string): string {
  return path.join(modelRoot, ...E5_MODEL_ID.split("/"));
}

export function hasLocalE5Model(modelRoot: string): boolean {
  const dir = e5ModelDir(modelRoot);
  return E5_REQUIRED_FILES.every((file) => fs.existsSync(path.join(dir, file)));
}

export type SidecarServerInfo = {
  pid: number;
  socketPath: string;
  token: string;
  modelId: string;
  dim: number;
  modelRoot: string;
  startedAt: string;
};

export type SidecarOptions = {
  startupTimeoutMs?: number;
  idleMinutes?: number;
  serverBin?: string;
  workerBin?: string;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isExecutable(target: string): boolean {
  try {
    fs.accessSync(target, fs.constants.X_OK);
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

export function resolveSidecarServerBin(
  env: Record<string, string | undefined>,
  homedir: string = os.homedir(),
): string | null {
  const candidates = [
    env.PI_EMBED_SERVER_BIN?.trim(),
    path.join(homedir, ".local/lib/pi-agent/server/current/bin/embed"),
    path.join(homedir, "work/pi-clients/server/embed/zig-out/bin/embed"),
  ];
  for (const candidate of candidates) {
    if (candidate && isExecutable(candidate)) return candidate;
  }
  return null;
}

export function resolveSidecarWorkerBin(
  serverBin: string,
  env: Record<string, string | undefined>,
  homedir: string = os.homedir(),
): string | null {
  const candidates = [
    env.PI_EMBED_WORKER_BIN?.trim(),
    path.join(path.dirname(serverBin), "embed-worker"),
    path.join(
      homedir,
      "work/pi-clients/server/embed/worker/target/release/embed-worker",
    ),
  ];
  for (const candidate of candidates) {
    if (candidate && isExecutable(candidate)) return candidate;
  }
  return null;
}

export function sidecarRunDir(env: Record<string, string | undefined>): string {
  const override = env.PI_MEMORY_RUN_DIR?.trim();
  if (override) return override;
  return path.join(resolveMemoryDir(env, os.homedir()), "run");
}

function sidecarKey(modelRoot: string): string {
  return createHash("sha256")
    .update(path.resolve(modelRoot))
    .digest("hex")
    .slice(0, 10);
}

export function sidecarInfoPath(runDir: string, modelRoot: string): string {
  return path.join(runDir, `embed-server-${sidecarKey(modelRoot)}.json`);
}

export function sidecarSocketPath(runDir: string, modelRoot: string): string {
  return path.join(runDir, `embed-server-${sidecarKey(modelRoot)}.sock`);
}

function isSidecarInfo(value: unknown): value is SidecarServerInfo {
  if (!value || typeof value !== "object") return false;
  const info = value as Record<string, unknown>;
  return (
    typeof info.pid === "number" &&
    typeof info.socketPath === "string" &&
    info.socketPath.length > 0 &&
    typeof info.token === "string" &&
    info.token.length > 0 &&
    typeof info.modelId === "string" &&
    typeof info.dim === "number" &&
    typeof info.modelRoot === "string" &&
    typeof info.startedAt === "string"
  );
}

function readServerInfo(infoPath: string): SidecarServerInfo | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(infoPath, "utf8"));
    return isSidecarInfo(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function unixRequest(
  socketPath: string,
  method: string,
  requestPath: string,
  token: string,
  body: string | undefined,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = {
      authorization: `Bearer ${token}`,
      connection: "close",
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(body);
    }
    const req = http.request(
      {
        socketPath,
        path: requestPath,
        method,
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("embed server timeout"));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function isServerReady(info: SidecarServerInfo): Promise<boolean> {
  try {
    const response = await unixRequest(
      info.socketPath,
      "GET",
      "/health",
      info.token,
      undefined,
      1500,
    );
    if (response.status !== 200) return false;
    const payload = JSON.parse(response.body) as {
      ok?: unknown;
      modelId?: unknown;
      pid?: unknown;
    };
    return (
      payload.ok === true &&
      payload.modelId === E5_MODEL_ID &&
      payload.pid === info.pid
    );
  } catch {
    return false;
  }
}

function createSidecarClient(info: SidecarServerInfo): TextEmbedder {
  return {
    modelId: info.modelId,
    dim: info.dim,
    async embed(texts: string[]): Promise<Float32Array[]> {
      if (texts.length === 0) return [];
      const response = await unixRequest(
        info.socketPath,
        "POST",
        "/embed",
        info.token,
        JSON.stringify({ texts }),
        30_000,
      );
      if (response.status !== 200) {
        throw new Error(`embed server error ${response.status}`);
      }
      const payload = JSON.parse(response.body) as { vectors?: unknown };
      if (!Array.isArray(payload.vectors)) {
        throw new Error("embed server returned no vectors");
      }
      return payload.vectors.map((row) =>
        normalizeVector(
          Float32Array.from(Array.isArray(row) ? (row as number[]) : []),
        ),
      );
    },
  };
}

export async function loadSidecarEmbedder(
  modelRoot: string,
  runDir: string,
  options: SidecarOptions = {},
): Promise<TextEmbedder | null> {
  if (!hasLocalE5Model(modelRoot)) return null;
  const serverBin =
    options.serverBin ?? resolveSidecarServerBin(process.env, os.homedir());
  if (!serverBin) return null;
  const workerBin =
    options.workerBin ??
    resolveSidecarWorkerBin(serverBin, process.env, os.homedir());
  if (!workerBin) return null;

  const startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
  const idleMinutes = options.idleMinutes ?? 30;
  const modelDir = e5ModelDir(modelRoot);
  const infoPath = sidecarInfoPath(runDir, modelRoot);
  const socketPath = sidecarSocketPath(runDir, modelRoot);
  const lockPath = `${infoPath}.lock`;
  const token = randomBytes(24).toString("hex");
  const deadline = Date.now() + startupTimeoutMs;
  let lockOwned = false;
  const state: { child: ChildProcess | null; exited: boolean } = {
    child: null,
    exited: false,
  };

  const releaseLock = (): void => {
    if (!lockOwned) return;
    lockOwned = false;
    try {
      fs.unlinkSync(lockPath);
    } catch {
      /* lock already gone */
    }
  };

  const spawnServer = (): void => {
    state.child = spawn(serverBin, [], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        PI_EMBED_SERVER_MODEL_ROOT: modelDir,
        PI_EMBED_SERVER_INFO_PATH: infoPath,
        PI_EMBED_SERVER_SOCKET_PATH: socketPath,
        PI_EMBED_SERVER_TOKEN: token,
        PI_EMBED_SERVER_IDLE_MINUTES: String(idleMinutes),
        PI_EMBED_WORKER_BIN: workerBin,
      },
    });
    state.child.once("exit", () => {
      state.exited = true;
    });
    state.child.once("error", () => {
      state.exited = true;
    });
    state.child.unref();
  };

  while (Date.now() < deadline) {
    const info = readServerInfo(infoPath);
    if (
      info &&
      path.resolve(info.modelRoot) === path.resolve(modelDir) &&
      info.socketPath === socketPath &&
      info.modelId === E5_MODEL_ID
    ) {
      if (await isServerReady(info)) {
        if (state.child) {
          state.child.removeAllListeners();
          state.child = null;
        }
        releaseLock();
        return createSidecarClient(info);
      }
      try {
        const current = readServerInfo(infoPath);
        if (current?.token === info.token) fs.unlinkSync(infoPath);
      } catch {
        /* already removed */
      }
    }
    if (!lockOwned && !state.child) {
      try {
        fs.mkdirSync(runDir, { recursive: true });
        const fd = fs.openSync(lockPath, "wx");
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, at: Date.now() }),
        );
        fs.closeSync(fd);
        lockOwned = true;
        spawnServer();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          try {
            const stat = fs.statSync(lockPath);
            if (Date.now() - stat.mtimeMs > startupTimeoutMs + 5000) {
              fs.unlinkSync(lockPath);
            }
          } catch {
            /* lock changed */
          }
        }
      }
    }
    if (lockOwned && state.exited) break;
    await sleep(100);
  }
  if (state.child) {
    state.child.removeAllListeners();
    state.child = null;
  }
  releaseLock();
  return null;
}

export function resolveSidecarStartupTimeoutMs(
  env: Record<string, string | undefined>,
): number {
  const raw = env.PI_MEMORY_EMBED_SERVER_START_TIMEOUT_MS?.trim();
  if (!raw) return 20_000;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 20_000;
}

export function resolveSidecarIdleMinutes(
  env: Record<string, string | undefined>,
): number {
  const raw = env.PI_MEMORY_EMBED_SERVER_IDLE_MINUTES?.trim();
  if (!raw) return 30;
  const lower = raw.toLowerCase();
  if (lower === "0" || lower === "off" || lower === "false") return 0;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : 30;
}

export async function loadConfiguredEmbedder(): Promise<TextEmbedder | null> {
  const modelRoot = resolveEmbedderModelRoot(process.env, os.homedir());
  if (!hasLocalE5Model(modelRoot)) return null;
  return loadSidecarEmbedder(modelRoot, sidecarRunDir(process.env), {
    startupTimeoutMs: resolveSidecarStartupTimeoutMs(process.env),
    idleMinutes: resolveSidecarIdleMinutes(process.env),
  });
}
