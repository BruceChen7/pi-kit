import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import webSearchExtension from "./index.js";

const indexSource = fs.readFileSync(
  new URL("./index.ts", import.meta.url),
  "utf8",
);

describe("web-search startup cost", () => {
  it("does not import the search pipeline statically", () => {
    expect(indexSource).not.toMatch(
      /^import\s+(?!type\b)[^;]*from\s+"\.\/web-search\.js"/m,
    );
    expect(indexSource).toMatch(/await import\("\.\/web-search\.js"\)/);
  });

  it("registers the web_search tool and settings command without it", () => {
    const registered: string[] = [];
    const pi = {
      on: vi.fn(),
      registerCommand: vi.fn(),
      registerTool: vi.fn((tool: { name: string }) =>
        registered.push(tool.name),
      ),
    };

    webSearchExtension(
      pi as unknown as Parameters<typeof webSearchExtension>[0],
    );

    expect(registered).toEqual(["web_search"]);
    expect(pi.registerCommand).toHaveBeenCalled();
  });
});
