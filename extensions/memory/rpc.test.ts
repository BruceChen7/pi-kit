import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSidecarRpc, MemoryRpcError } from "./rpc.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function fakeClient(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mem-client-"));
  dirs.push(dir);
  const script = path.join(dir, "memory-worker");
  fs.writeFileSync(script, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return script;
}

const echoClient = () =>
  fakeClient(`
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const index = buffer.indexOf("\\n");
    if (index < 0) break;
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.method === "fail") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: false, code: "conflict", message: "stale base_hash" }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { method: req.method, params: req.params, pid: process.pid } }) + "\\n");
    }
  }
});
`);

describe("sidecar memory RPC client", () => {
  it("proxies calls through one persistent memory-worker process and matches ids", async () => {
    const bin = echoClient();
    const rpc = createSidecarRpc({
      env: { ...process.env, PI_MEMORY_WORKER_BIN: bin },
      homedir: os.homedir(),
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
    } finally {
      rpc.close?.();
    }
  });

  it("surfaces client error envelopes as MemoryRpcError", async () => {
    const bin = echoClient();
    const rpc = createSidecarRpc({
      env: { ...process.env, PI_MEMORY_WORKER_BIN: bin },
      homedir: os.homedir(),
    });
    try {
      await expect(rpc.call("fail", {})).rejects.toMatchObject({
        code: "conflict",
        message: "stale base_hash",
      });
      await expect(rpc.call("fail", {})).rejects.toBeInstanceOf(MemoryRpcError);
    } finally {
      rpc.close?.();
    }
  });

  it("fails unavailable when the client binary is missing", async () => {
    const rpc = createSidecarRpc({
      env: {
        ...process.env,
        PI_MEMORY_WORKER_BIN: "/nonexistent/memory-worker",
        PI_EMBED_SERVER_BIN: "/nonexistent/embed",
      },
      homedir: "/nonexistent-home",
    });
    await expect(rpc.call("ext.hot", {})).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("memory-worker binary not found"),
    });
  });
});
