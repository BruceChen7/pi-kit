import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSidecarRpc, MemoryRpcError } from "./rpc.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    const runDir = path.join(dir, "run");
    try {
      for (const name of fs.readdirSync(runDir)) {
        if (!name.startsWith("embed-server-") || !name.endsWith(".json"))
          continue;
        try {
          const info = JSON.parse(
            fs.readFileSync(path.join(runDir, name), "utf8"),
          );
          if (typeof info.pid === "number") process.kill(info.pid, "SIGTERM");
        } catch {}
      }
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mem-direct-"));
  dirs.push(dir);
  return dir;
}

function fakeEmbed(): string {
  const dir = tempDir();
  const script = path.join(dir, "embed");
  fs.writeFileSync(
    script,
    `#!${process.execPath}
const fs = require("node:fs");
const http = require("node:http");
const socketPath = process.env.PI_EMBED_SERVER_SOCKET_PATH;
const infoPath = process.env.PI_EMBED_SERVER_INFO_PATH;
const token = process.env.PI_EMBED_SERVER_TOKEN;
let busyOnce = false;
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== "Bearer " + token) {
    res.statusCode = 403;
    res.end(JSON.stringify({ ok: false, code: "forbidden", message: "forbidden" }));
    return;
  }
  if (req.method === "GET" && req.url === "/health") {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, pid: process.pid }));
    return;
  }
  if (req.method === "POST" && req.url === "/memory") {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const request = JSON.parse(raw);
      if (request.method === "fail") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: false, code: "conflict", message: "stale base_hash" }));
        return;
      }
      if (request.method === "busy-once" && !busyOnce) {
        busyOnce = true;
        res.statusCode = 503;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: false, code: "busy", message: "memory busy" }));
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, result: { method: request.method, params: request.params, pid: process.pid } }));
    });
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(socketPath, () => {
  fs.writeFileSync(infoPath, JSON.stringify({
    pid: process.pid,
    socketPath,
    token,
    modelId: "Xenova/multilingual-e5-small",
    dim: 384,
    modelRoot: process.env.PI_EMBED_SERVER_MODEL_ROOT,
    startedAt: String(Date.now()),
  }));
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    { mode: 0o755 },
  );
  return script;
}

function rpcEnv(
  dir: string,
  embed: string,
): Record<string, string | undefined> {
  return {
    ...process.env,
    PI_MEMORY_DIR: dir,
    PI_MEMORY_MODEL_DIR: path.join(dir, "models"),
    PI_MEMORY_RUN_DIR: path.join(dir, "run"),
    PI_EMBED_SERVER_BIN: embed,
    PI_MEMORY_EMBED_SERVER_START_TIMEOUT_MS: "5000",
  };
}

describe("sidecar memory RPC direct UDS client", () => {
  it("spawns embed lazily and serves concurrent calls over the sidecar", async () => {
    const dir = tempDir();
    const rpc = createSidecarRpc({
      env: rpcEnv(dir, fakeEmbed()),
      homedir: dir,
    });
    try {
      const [hot, section] = await Promise.all([
        rpc.call<{ method: string; params: unknown; pid: number }>("ext.hot", {
          limit: 2,
        }),
        rpc.call<{ method: string; params: unknown; pid: number }>(
          "ext.section",
          { id: 7 },
        ),
      ]);
      expect(hot).toMatchObject({ method: "ext.hot", params: { limit: 2 } });
      expect(section).toMatchObject({
        method: "ext.section",
        params: { id: 7 },
      });
      expect(section.pid).toBe(hot.pid);
      const runDir = path.join(dir, "run");
      const infoName = fs
        .readdirSync(runDir)
        .find(
          (name) => name.startsWith("embed-server-") && name.endsWith(".json"),
        );
      expect(infoName).toBeDefined();
      expect(fs.existsSync(path.join(runDir, `${infoName}.lock`))).toBe(false);
    } finally {
      rpc.close?.();
    }
  });

  it("retries busy responses and surfaces error envelopes", async () => {
    const dir = tempDir();
    const rpc = createSidecarRpc({
      env: rpcEnv(dir, fakeEmbed()),
      homedir: dir,
    });
    try {
      await expect(rpc.call("busy-once", {})).resolves.toMatchObject({
        method: "busy-once",
      });
      await expect(rpc.call("fail", {})).rejects.toMatchObject({
        code: "conflict",
        message: "stale base_hash",
      });
      await expect(rpc.call("fail", {})).rejects.toBeInstanceOf(MemoryRpcError);
    } finally {
      rpc.close?.();
    }
  });

  it("fails unavailable when the embed binary is missing", async () => {
    const dir = tempDir();
    const rpc = createSidecarRpc({
      env: {
        ...process.env,
        PI_MEMORY_DIR: dir,
        PI_MEMORY_MODEL_DIR: path.join(dir, "models"),
        PI_MEMORY_RUN_DIR: path.join(dir, "run"),
        PI_EMBED_SERVER_BIN: "/nonexistent/embed",
        PI_MEMORY_WORKER_BIN: "/nonexistent/memory-worker",
      },
      homedir: dir,
    });
    await expect(rpc.call("ext.hot", {})).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("embed binary not found"),
    });
  });
});
