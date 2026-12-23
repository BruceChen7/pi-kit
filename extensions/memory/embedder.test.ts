import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  E5_MODEL_ID,
  E5_REQUIRED_FILES,
  e5ModelDir,
  hasLocalE5Model,
  loadSidecarEmbedder,
  resolveSidecarIdleMinutes,
  resolveSidecarServerBin,
  resolveSidecarStartupTimeoutMs,
  resolveSidecarWorkerBin,
  sidecarInfoPath,
  sidecarRunDir,
  sidecarSocketPath,
} from "./embedder.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-memory-embedder-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("e5 embedder loader", () => {
  it("resolves the model directory under the model root", () => {
    expect(e5ModelDir("/models")).toBe(
      path.join("/models", ...E5_MODEL_ID.split("/")),
    );
  });

  it("detects a local model only when all required files exist", () => {
    const root = tempDir();
    expect(hasLocalE5Model(root)).toBe(false);
    const dir = e5ModelDir(root);
    for (const file of E5_REQUIRED_FILES) {
      const target = path.join(dir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "");
    }
    expect(hasLocalE5Model(root)).toBe(true);
    expect(fs.existsSync(path.join(dir, "onnx/model_quantized.onnx"))).toBe(
      true,
    );
  });

  it("returns null without attempting to start a server when the model is missing", async () => {
    const root = tempDir();
    expect(await loadSidecarEmbedder(root, tempDir())).toBeNull();
  });

  it("resolves the sidecar binary and worker from env or sibling paths", () => {
    const dir = tempDir();
    const server = path.join(dir, "embed");
    const worker = path.join(dir, "embed-worker");
    fs.writeFileSync(server, "");
    fs.writeFileSync(worker, "");
    fs.chmodSync(server, 0o755);
    fs.chmodSync(worker, 0o755);
    expect(resolveSidecarServerBin({ PI_EMBED_SERVER_BIN: server }, dir)).toBe(
      server,
    );
    expect(resolveSidecarWorkerBin(server, {}, dir)).toBe(worker);
    expect(
      resolveSidecarWorkerBin(server, { PI_EMBED_WORKER_BIN: worker }, dir),
    ).toBe(worker);
    expect(resolveSidecarServerBin({}, dir)).toBeNull();
  });

  it("parses sidecar startup/idle env values", () => {
    expect(resolveSidecarStartupTimeoutMs({})).toBe(20_000);
    expect(
      resolveSidecarStartupTimeoutMs({
        PI_MEMORY_EMBED_SERVER_START_TIMEOUT_MS: "5000",
      }),
    ).toBe(5000);
    expect(resolveSidecarIdleMinutes({})).toBe(30);
    expect(
      resolveSidecarIdleMinutes({ PI_MEMORY_EMBED_SERVER_IDLE_MINUTES: "0" }),
    ).toBe(0);
    expect(
      resolveSidecarIdleMinutes({ PI_MEMORY_EMBED_SERVER_IDLE_MINUTES: "10" }),
    ).toBe(10);
  });

  it("derives stable sidecar runtime paths per model root", () => {
    const env = { PI_MEMORY_DIR: "/tmp/pi-memory-test-dir" };
    expect(sidecarRunDir(env)).toBe("/tmp/pi-memory-test-dir/run");
    expect(sidecarRunDir({ ...env, PI_MEMORY_RUN_DIR: "/tmp/run-x" })).toBe(
      "/tmp/run-x",
    );
    const first = sidecarInfoPath("/tmp/run-x", "/models/a");
    const second = sidecarInfoPath("/tmp/run-x", "/models/b");
    expect(first).not.toBe(second);
    expect(first).toBe(sidecarInfoPath("/tmp/run-x", "/models/a"));
    expect(sidecarSocketPath("/tmp/run-x", "/models/a")).toMatch(/\.sock$/);
  });
});
