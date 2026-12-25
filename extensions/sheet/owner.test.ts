import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  designIdFromToolResult,
  designIdsFromTranscript,
  listOwnedDesignIds,
  ownerFilePath,
  readDesignOwner,
  recordDesignOwner,
} from "./owner.js";

const tempDirs: string[] = [];

function tempOwnerDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheet-owners-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("design ownership tool detection", () => {
  it("recognizes createDesign results and authoring tool inputs", () => {
    expect(
      designIdFromToolResult({
        toolName: "mcp__sheet__createDesign",
        input: { name: "Prototype" },
        content: [{ type: "text", text: '{"id":"design_new","revision":0}' }],
      }),
    ).toBe("design_new");

    expect(
      designIdFromToolResult({
        toolName: "mcp__sheet__writeHtml",
        input: { designId: "design_1", html: "<div/>" },
        content: [],
      }),
    ).toBe("design_1");
  });

  it("ignores read-only tools, other servers, failures and missing ids", () => {
    expect(
      designIdFromToolResult({
        toolName: "mcp__sheet__getWebDocument",
        input: { designId: "design_1" },
        content: [],
      }),
    ).toBeUndefined();
    expect(
      designIdFromToolResult({
        toolName: "mcp__other__writeHtml",
        input: { designId: "design_1" },
        content: [],
      }),
    ).toBeUndefined();
    expect(
      designIdFromToolResult({
        toolName: "mcp__sheet__writeHtml",
        input: { designId: "design_1" },
        content: [],
        isError: true,
      }),
    ).toBeUndefined();
    expect(
      designIdFromToolResult({
        toolName: "mcp__sheet__createDesign",
        input: {},
        content: [{ type: "text", text: "not json" }],
      }),
    ).toBeUndefined();
  });

  it("extracts created and authored design ids from session transcripts", () => {
    const entries = [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call_1",
              name: "mcp__sheet__createDesign",
              arguments: { name: "New" },
            },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "mcp__sheet__createDesign",
          content: [{ type: "text", text: '{"id":"design_a"}' }],
          isError: false,
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call_2",
              name: "mcp__sheet__writeHtml",
              arguments: { designId: "design_b", html: "<div/>" },
            },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call_2",
          toolName: "mcp__sheet__writeHtml",
          content: [],
          isError: false,
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call_3",
          toolName: "mcp__sheet__createDesign",
          content: [{ type: "text", text: '{"id":"design_failed"}' }],
          isError: true,
        },
      },
    ];
    expect(designIdsFromTranscript(entries)).toEqual(["design_a", "design_b"]);
  });
});

describe("design ownership registry", () => {
  it("records the first owner and lists designs by session and Sheet url", () => {
    const dir = tempOwnerDir();
    const url = "http://127.0.0.1:4100/mcp";
    expect(
      recordDesignOwner(dir, url, {
        designId: "design_1",
        sessionId: "session-a",
        recordedAt: 100,
      }),
    ).toBe(true);
    expect(
      recordDesignOwner(dir, url, {
        designId: "design_1",
        sessionId: "session-b",
        recordedAt: 200,
      }),
    ).toBe(false);
    expect(
      recordDesignOwner(dir, "http://127.0.0.1:4101/mcp", {
        designId: "design_2",
        sessionId: "session-b",
        recordedAt: 300,
      }),
    ).toBe(true);

    expect(readDesignOwner(dir, url, "design_1")).toMatchObject({
      designId: "design_1",
      sessionId: "session-a",
      recordedAt: 100,
    });
    expect(
      listOwnedDesignIds(dir, "http://localhost:4100/mcp/", "session-a"),
    ).toEqual(["design_1"]);
    expect(listOwnedDesignIds(dir, url, "session-b")).toEqual([]);
    expect(
      listOwnedDesignIds(dir, "http://127.0.0.1:4101/mcp", "session-b"),
    ).toEqual(["design_2"]);
    expect(fs.existsSync(ownerFilePath(dir, url, "design_1"))).toBe(true);
    expect(
      fs.readdirSync(path.dirname(ownerFilePath(dir, url, "design_1"))),
    ).toEqual(["design_1.json"]);
  });
});
