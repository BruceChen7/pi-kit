import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_POLL_MS,
  DEFAULT_URL,
  MIN_POLL_MS,
  parseSheetConfig,
  readSheetConfig,
  writeSheetConfig,
} from "./config.js";

const tempDirs: string[] = [];

function tempConfigPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheet-ext-"));
  tempDirs.push(dir);
  return path.join(dir, "sheet.json");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("sheet config", () => {
  it("uses defaults when the file is missing and applies env overrides", () => {
    const file = path.join(tempConfigPath(), "missing.json");
    const defaults = readSheetConfig(file, {});
    expect(defaults.ok).toBe(true);
    if (!defaults.ok) return;
    expect(defaults.config).toEqual({
      url: DEFAULT_URL,
      inbox: true,
      pollMs: DEFAULT_POLL_MS,
    });
    expect(defaults.source).toBe("defaults");

    const overridden = readSheetConfig(file, {
      SHEET_MCP_URL: "http://127.0.0.1:4101/mcp",
      SHEET_INBOX: "off",
      SHEET_INBOX_POLL_MS: "1200",
    });
    expect(overridden.ok).toBe(true);
    if (!overridden.ok) return;
    expect(overridden.config).toEqual({
      url: "http://127.0.0.1:4101/mcp",
      inbox: false,
      pollMs: 1200,
    });
  });

  it("ignores invalid env poll values instead of breaking the defaults", () => {
    const loaded = readSheetConfig(path.join(tempConfigPath(), "none.json"), {
      SHEET_INBOX_POLL_MS: "nope",
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.config.pollMs).toBe(DEFAULT_POLL_MS);
  });

  it("round-trips a written config and creates parent directories", () => {
    const file = tempConfigPath();
    writeSheetConfig(file, {
      url: "http://127.0.0.1:4999/mcp",
      inbox: false,
      pollMs: 2000,
    });
    const loaded = readSheetConfig(file, {});
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded).toMatchObject({ source: file });
    expect(loaded.config).toEqual({
      url: "http://127.0.0.1:4999/mcp",
      inbox: false,
      pollMs: 2000,
    });
  });

  it("reports invalid JSON with the file path", () => {
    const file = tempConfigPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    const loaded = readSheetConfig(file, {});
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.message).toContain(file);
    expect(loaded.message).toContain("invalid JSON");
  });

  it("rejects malformed fields", () => {
    expect(parseSheetConfig([], "file")).toMatchObject({ kind: "invalid" });
    expect(parseSheetConfig({ url: "not a url" }, "file")).toMatchObject({
      kind: "invalid",
    });
    expect(parseSheetConfig({ inbox: "yes" }, "file")).toMatchObject({
      kind: "invalid",
    });
    expect(parseSheetConfig({ pollMs: MIN_POLL_MS - 1 }, "file")).toMatchObject(
      { kind: "invalid" },
    );
    expect(parseSheetConfig({ pollMs: "fast" }, "file")).toMatchObject({
      kind: "invalid",
    });
    expect(
      parseSheetConfig(
        { url: "http://127.0.0.1:4100/mcp", inbox: false, pollMs: 900 },
        "file",
      ),
    ).toEqual({
      url: "http://127.0.0.1:4100/mcp",
      inbox: false,
      pollMs: 900,
    });
  });
});
