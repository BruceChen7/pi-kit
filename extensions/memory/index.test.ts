import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TextEmbedder } from "./embedder.ts";
import { createMemoryExtension, type MemoryExtensionDeps } from "./index.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

type RegisteredTool = {
  name: string;
  execute: (
    id: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{
    content: Array<{ type: string; text?: string }>;
    details: unknown;
  }>;
};

type Command = {
  description?: string;
  handler: (args: string, ctx: unknown) => unknown;
};

type SentMessage = {
  message: { customType: string; content: string };
  options: unknown;
};

type Harness = {
  handlers: Map<string, Handler[]>;
  tools: Map<string, RegisteredTool>;
  commands: Map<string, Command>;
  sentMessages: SentMessage[];
  emit: (
    name: string,
    event: unknown,
    sessionId?: string,
    cwd?: string,
  ) => Promise<unknown[]>;
  callTool: (
    name: string,
    params: unknown,
  ) => Promise<{
    text: string;
    details: Record<string, unknown>;
  }>;
  shutdown: () => Promise<void>;
};

function makeCtx(sessionId: string, cwd: string) {
  return {
    cwd,
    sessionManager: { getSessionId: () => sessionId },
    ui: { notify: () => {} },
  };
}

function createHarness(
  defaultCwd: string,
  deps?: MemoryExtensionDeps,
): Harness {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, RegisteredTool>();
  const commands = new Map<string, Command>();
  const sentMessages: SentMessage[] = [];
  const pi = {
    on: (name: string, handler: Handler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {};
    },
    registerTool: (tool: RegisteredTool) => {
      tools.set(tool.name, tool);
    },
    registerCommand: (name: string, command: Command) => {
      commands.set(name, command);
    },
    sendMessage: async (message: SentMessage["message"], options: unknown) => {
      sentMessages.push({ message, options });
    },
  };
  createMemoryExtension(pi as unknown as ExtensionAPI, deps);

  const emit = async (
    name: string,
    event: unknown,
    sessionId = "session-a",
    cwd = defaultCwd,
  ): Promise<unknown[]> => {
    const list = handlers.get(name) ?? [];
    const results: unknown[] = [];
    for (const handler of list) {
      results.push(await handler(event, makeCtx(sessionId, cwd)));
    }
    return results;
  };

  const callTool = async (name: string, params: unknown) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`tool ${name} not registered`);
    const result = await tool.execute(
      "call-1",
      params,
      undefined,
      undefined,
      makeCtx("session-a", defaultCwd),
    );
    const text = result.content
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("\n");
    return { text, details: result.details as Record<string, unknown> };
  };

  const shutdown = async () => {
    await emit("session_shutdown", {
      type: "session_shutdown",
      reason: "quit",
    });
  };

  return {
    handlers,
    tools,
    commands,
    sentMessages,
    emit,
    callTool,
    shutdown,
  };
}

function beforeAgentStartEvent(prompt: string) {
  return {
    type: "before_agent_start",
    messageType: "user",
    prompt,
    images: undefined,
    systemPrompt: "base prompt",
    systemPromptOptions: { sections: {} as Record<string, string> },
  };
}

let dir: string;
let harnesses: Harness[] = [];
const previousDir = process.env.PI_MEMORY_DIR;
const previousDisabled = process.env.PI_MEMORY_DISABLED;
const previousCheckupHours = process.env.PI_MEMORY_CHECKUP_HOURS;
const previousAutoArbitrate = process.env.PI_MEMORY_AUTO_ARBITRATE;
const previousModelDir = process.env.PI_MEMORY_MODEL_DIR;
const previousEmbedTimeout = process.env.PI_MEMORY_EMBED_TIMEOUT_MS;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-memory-index-"));
  process.env.PI_MEMORY_DIR = dir;
  delete process.env.PI_MEMORY_DISABLED;
  delete process.env.PI_MEMORY_CHECKUP_HOURS;
  delete process.env.PI_MEMORY_AUTO_ARBITRATE;
  delete process.env.PI_MEMORY_MODEL_DIR;
  delete process.env.PI_MEMORY_EMBED_TIMEOUT_MS;
  harnesses = [];
});

afterEach(async () => {
  for (const harness of harnesses) {
    await harness.shutdown();
  }
  if (previousDir === undefined) delete process.env.PI_MEMORY_DIR;
  else process.env.PI_MEMORY_DIR = previousDir;
  if (previousDisabled === undefined) delete process.env.PI_MEMORY_DISABLED;
  else process.env.PI_MEMORY_DISABLED = previousDisabled;
  if (previousCheckupHours === undefined)
    delete process.env.PI_MEMORY_CHECKUP_HOURS;
  else process.env.PI_MEMORY_CHECKUP_HOURS = previousCheckupHours;
  if (previousAutoArbitrate === undefined)
    delete process.env.PI_MEMORY_AUTO_ARBITRATE;
  else process.env.PI_MEMORY_AUTO_ARBITRATE = previousAutoArbitrate;
  if (previousModelDir === undefined) delete process.env.PI_MEMORY_MODEL_DIR;
  else process.env.PI_MEMORY_MODEL_DIR = previousModelDir;
  if (previousEmbedTimeout === undefined)
    delete process.env.PI_MEMORY_EMBED_TIMEOUT_MS;
  else process.env.PI_MEMORY_EMBED_TIMEOUT_MS = previousEmbedTimeout;
  fs.rmSync(dir, { recursive: true, force: true });
});

function harness(deps?: MemoryExtensionDeps): Harness {
  const created = createHarness(dir, deps);
  harnesses.push(created);
  return created;
}

describe("extension registration", () => {
  it("registers the memory tools and the /memory command", () => {
    const h = harness();
    expect([...h.tools.keys()].sort()).toEqual([
      "memory_arbitrate",
      "memory_doctor",
      "memory_hot",
      "memory_query",
      "memory_section",
      "memory_timeline",
      "memory_touch",
      "memory_upsert",
    ]);
    expect(h.commands.has("memory")).toBe(true);
  });

  it("registers nothing when PI_MEMORY_DISABLED is set", () => {
    process.env.PI_MEMORY_DISABLED = "1";
    const h = harness();
    expect(h.tools.size).toBe(0);
    expect(h.handlers.size).toBe(0);
  });
});

describe("tools and cross-session recall", () => {
  it("persists through tools and recalls the claim in a new session", async () => {
    const first = harness();
    await first.emit("session_start", { type: "session_start" });

    const created = await first.callTool("memory_upsert", {
      claim: "The memory store lives at ~/.pi/agent/memory/memory.db.",
      keywords: "memory sqlite storage",
      links: "none",
      body: "SQLite with WAL enabled.",
      anchors: "extensions/memory/store.ts:1",
    });
    expect(created.text).toContain("Created memory #1");
    expect(created.details.ok).toBe(true);

    const queried = await first.callTool("memory_query", {
      query: "where is the sqlite memory store?",
    });
    expect(queried.text).toContain("#1");
    expect(queried.text).not.toContain("SQLite with WAL enabled.");

    const section = await first.callTool("memory_section", { id: 1 });
    expect(section.text).toContain("SQLite with WAL enabled.");
    expect(section.details.base_hash).toMatch(/^[0-9a-f]{16}$/);

    const touched = await first.callTool("memory_touch", { id: 1 });
    expect(touched.text).toContain("use_count: 1");

    const hot = await first.callTool("memory_hot", {});
    expect(hot.text).toContain("memory.db");
    await first.shutdown();

    const second = harness();
    await second.emit("session_start", { type: "session_start" }, "session-b");
    const event = beforeAgentStartEvent(
      "where does the sqlite memory store live?",
    );
    const [result] = await second.emit(
      "before_agent_start",
      event,
      "session-b",
    );
    const message = (
      result as { message?: { customType: string; content: string } }
    )?.message;
    expect(message?.customType).toBe("memory-context");
    expect(message?.content).toContain("<memory-recall>");
    expect(message?.content).toContain("#1 The memory store lives at");
    expect(event.systemPromptOptions.sections.memory).toContain("memory_query");

    const repeatEvent = beforeAgentStartEvent(
      "where does the sqlite memory store live?",
    );
    const [repeat] = await second.emit(
      "before_agent_start",
      repeatEvent,
      "session-b",
    );
    expect(repeat).toBeUndefined();

    const [again] = await second.emit(
      "before_agent_start",
      beforeAgentStartEvent("where does the sqlite memory store live?"),
      "session-b",
    );
    const againMessage = (
      again as { message?: { content: string } } | undefined
    )?.message;
    expect(againMessage?.content).toContain("#1 The memory store lives at");
  });

  it("keeps pinned claims out of the system prompt and serves them via memory_hot", async () => {
    const first = harness();
    await first.emit("session_start", { type: "session_start" });
    await first.callTool("memory_upsert", {
      claim: "Never force-push to main.",
      keywords: "git push main",
      links: "none",
      pinned: true,
      pin_reason: "team rule",
    });
    await first.shutdown();

    const second = harness();
    await second.emit("session_start", { type: "session_start" }, "session-b");
    const event = beforeAgentStartEvent("hello");
    await second.emit("before_agent_start", event, "session-b");
    const section = event.systemPromptOptions.sections.memory;
    expect(section).toContain("memory_hot");
    expect(section).not.toContain("Never force-push to main.");

    const hot = await second.callTool("memory_hot", {});
    expect(hot.text).toContain("Never force-push to main.");
    expect(hot.text).toContain("pinned");
  });
});

describe("compaction handoff", () => {
  it("writes a handoff before compaction and re-injects it on the next turn", async () => {
    const h = harness();
    await h.emit("session_start", { type: "session_start" });
    const compactionEvent = {
      type: "session_before_compact",
      preparation: {
        messagesToSummarize: [
          { role: "user", content: "Finish the P0 memory extension." },
          { role: "assistant", content: "SQLite store and tools are wired." },
        ],
        turnPrefixMessages: [],
      },
    };
    const [compactResult] = await h.emit(
      "session_before_compact",
      compactionEvent,
    );
    expect(compactResult).toBeUndefined();
    await h.emit("session_compact", {
      type: "session_compact",
      reason: "manual",
    });

    const event = beforeAgentStartEvent("zebra");
    const [result] = await h.emit("before_agent_start", event);
    const message = (result as { message?: { content: string } })?.message;
    expect(message?.content).toContain("<memory-handoff>");
    expect(message?.content).toContain("Finish the P0 memory extension.");
    expect(message?.content).toContain("SQLite store and tools are wired.");

    const [next] = await h.emit(
      "before_agent_start",
      beforeAgentStartEvent("zebra"),
    );
    expect(next).toBeUndefined();
  });

  it("injects the latest handoff when a new session starts", async () => {
    const first = harness();
    await first.emit("session_start", { type: "session_start" });
    await first.emit("session_before_compact", {
      type: "session_before_compact",
      preparation: {
        messagesToSummarize: [
          { role: "user", content: "Remember the deployment checklist." },
        ],
        turnPrefixMessages: [],
      },
    });
    await first.shutdown();

    const second = harness();
    await second.emit("session_start", { type: "session_start" }, "session-b");
    const [result] = await second.emit(
      "before_agent_start",
      beforeAgentStartEvent("zebra"),
      "session-b",
    );
    const message = (result as { message?: { content: string } })?.message;
    expect(message?.content).toContain("Remember the deployment checklist.");
  });

  it("isolates handoffs by project cwd", async () => {
    const projectA = path.join(dir, "project-a");
    const projectB = path.join(dir, "project-b");
    fs.mkdirSync(projectA);
    fs.mkdirSync(projectB);

    const first = harness();
    await first.emit(
      "session_start",
      { type: "session_start" },
      "s1",
      projectA,
    );
    await first.emit(
      "session_before_compact",
      {
        type: "session_before_compact",
        preparation: {
          messagesToSummarize: [
            { role: "user", content: "Only project A should see this." },
          ],
          turnPrefixMessages: [],
        },
      },
      "s1",
      projectA,
    );
    await first.shutdown();

    const other = harness();
    await other.emit(
      "session_start",
      { type: "session_start" },
      "s2",
      projectB,
    );
    const [miss] = await other.emit(
      "before_agent_start",
      beforeAgentStartEvent("zebra"),
      "s2",
      projectB,
    );
    expect(miss).toBeUndefined();

    const same = harness();
    await same.emit("session_start", { type: "session_start" }, "s3", projectA);
    const [hit] = await same.emit(
      "before_agent_start",
      beforeAgentStartEvent("zebra"),
      "s3",
      projectA,
    );
    const message = (hit as { message?: { content: string } })?.message;
    expect(message?.content).toContain("Only project A should see this.");
  });

  it("drops the pending handoff when compaction fails", async () => {
    const h = harness();
    await h.emit("session_start", { type: "session_start" });
    await h.emit("session_before_compact", {
      type: "session_before_compact",
      preparation: {
        messagesToSummarize: [
          { role: "user", content: "Should not be injected after failure." },
        ],
        turnPrefixMessages: [],
      },
    });
    await h.emit("session_compact_failed", {
      type: "session_compact_failed",
      reason: "manual",
      aborted: true,
    });
    const [result] = await h.emit(
      "before_agent_start",
      beforeAgentStartEvent("zebra"),
    );
    expect(result).toBeUndefined();
  });
});

describe("tool_call red line blocking", () => {
  it("blocks matching tool calls and records the violation", async () => {
    const h = harness();
    await h.emit("session_start", { type: "session_start" });
    await h.callTool("memory_upsert", {
      claim: "Never run rm -rf outside /tmp.",
      keywords: "rm destructive shell",
      links: "none",
      redline: {
        trigger: "rm\\s+-rf",
        correct_action: "Ask before deleting outside /tmp.",
        level: "block",
      },
    });

    const [blocked] = await h.emit("tool_call", {
      type: "tool_call",
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "rm -rf /Users/me/work" },
    });
    expect(blocked).toMatchObject({ block: true });
    expect((blocked as { reason: string }).reason).toContain(
      "Never run rm -rf outside /tmp.",
    );

    const [allowed] = await h.emit("tool_call", {
      type: "tool_call",
      toolName: "bash",
      toolCallId: "call-2",
      input: { command: "ls -la" },
    });
    expect(allowed).toBeUndefined();

    const section = await h.callTool("memory_section", { id: 1 });
    expect(section.text).toContain("violations=1");
  });
});

describe("P1 retrieval links and correction escalation", () => {
  it("requires links from the current turn's retrieval results", async () => {
    const h = harness();
    await h.emit("session_start", { type: "session_start" });
    const first = await h.callTool("memory_upsert", {
      claim: "SQLite is the memory store.",
      keywords: "sqlite memory",
      links: "none",
    });
    expect(first.text).toContain("Created memory #1");

    const noLinks = await h.callTool("memory_upsert", {
      claim: "WAL mode is enabled for the memory store.",
      keywords: "wal memory",
    });
    expect(noLinks.text).toContain("links is required on create");

    const notRetrieved = await h.callTool("memory_upsert", {
      claim: "WAL mode is enabled for the memory store.",
      keywords: "wal memory",
      links: [{ id: 1 }],
    });
    expect(notRetrieved.text).toContain("not retrieved this turn");

    const query = await h.callTool("memory_query", {
      query: "sqlite memory store",
    });
    expect(query.text).toContain("#1");
    const linked = await h.callTool("memory_upsert", {
      claim: "WAL mode is enabled for the memory store.",
      keywords: "wal memory",
      links: [{ id: 1, rel: "refines" }],
    });
    expect(linked.text).toContain("Created memory #2");
  });

  it("sends a pre-action correction notice on the second correction and blocks on the third", async () => {
    const h = harness();
    await h.emit("session_start", { type: "session_start" });
    await h.callTool("memory_upsert", {
      claim: "Always run tests with grep.",
      keywords: "grep tests",
      links: "none",
      redline: { trigger: "grep", level: "warn" },
    });

    const firstSection = await h.callTool("memory_section", { id: 1 });
    const firstCorrection = await h.callTool("memory_upsert", {
      id: 1,
      base_hash: firstSection.details.base_hash,
      claim: "Always run tests with rg.",
      corrected: "use rg instead of grep",
    });
    expect(firstCorrection.text).toContain("第 1 次纠正");

    const [allowed] = await h.emit("tool_call", {
      type: "tool_call",
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "grep foo" },
    });
    expect(allowed).toBeUndefined();
    expect(h.sentMessages).toHaveLength(0);

    const secondSection = await h.callTool("memory_section", { id: 1 });
    await h.callTool("memory_upsert", {
      id: 1,
      base_hash: secondSection.details.base_hash,
      claim: "Always run tests with rg, never grep.",
      corrected: "do not call grep",
    });
    const [noticed] = await h.emit("tool_call", {
      type: "tool_call",
      toolName: "bash",
      toolCallId: "call-2",
      input: { command: "grep foo" },
    });
    expect(noticed).toBeUndefined();
    expect(h.sentMessages).toHaveLength(1);
    expect(h.sentMessages[0]?.message.customType).toBe("memory-correction");
    expect(h.sentMessages[0]?.message.content).toContain("corrected 2 times");

    const thirdSection = await h.callTool("memory_section", { id: 1 });
    await h.callTool("memory_upsert", {
      id: 1,
      base_hash: thirdSection.details.base_hash,
      corrected: "still grepping",
    });
    const [blocked] = await h.emit("tool_call", {
      type: "tool_call",
      toolName: "bash",
      toolCallId: "call-3",
      input: { command: "grep foo" },
    });
    expect(blocked).toMatchObject({ block: true });
    expect((blocked as { reason: string }).reason).toContain(
      "corrected 3 times",
    );
  });
});

describe("/memory command", () => {
  it("lists, edits, shows and deletes memories from the command", async () => {
    const h = harness();
    await h.emit("session_start", { type: "session_start" });
    await h.callTool("memory_upsert", {
      claim: "Original command claim.",
      keywords: "command",
      links: "none",
    });
    const command = h.commands.get("memory");
    expect(command).toBeDefined();
    const notifications: Array<{ text: string; level: string }> = [];
    const commandCtx = {
      ui: {
        notify: (text: string, level = "info") =>
          notifications.push({ text, level }),
      },
    };
    const run = async (args: string) => {
      await command?.handler(args, commandCtx);
      return notifications.at(-1);
    };

    expect((await run("list"))?.text).toContain(
      "#1 [active] Original command claim.",
    );
    expect((await run("edit 1 Edited command claim."))?.text).toContain(
      "Edited command claim.",
    );
    expect((await run("show 1"))?.text).toContain("Edited command claim.");
    expect((await run("embed"))?.text).toContain(
      "Embedding pending memories in background.",
    );
    expect((await run("doctor"))?.text).toContain("## memory_doctor");
    expect((await run("delete 1"))?.text).toContain("Deleted memory #1");
    expect((await run("show 1"))?.level).toBe("warning");
    expect((await run("unknown"))?.level).toBe("warning");
  });
});

describe("supplement reminder at settle", () => {
  it("surfaces failed writes and provisional claims once, then stops", async () => {
    const h = harness();
    await h.emit("session_start", { type: "session_start" });
    await h.emit("before_agent_start", beforeAgentStartEvent("hello"));

    const failed = await h.callTool("memory_upsert", {
      claim: "WAL mode is enabled.",
      keywords: "wal",
    });
    expect(failed.text).toContain("links is required on create");

    const provisional = await h.callTool("memory_upsert", {
      claim: "Temporary claim awaiting verification.",
      keywords: "temporary",
      links: "none",
      provisional: 2,
    });
    expect(provisional.text).toContain("补提");

    const [settled] = await h.emit("agent_before_settle", {
      type: "agent_before_settle",
    });
    const result = settled as {
      entries?: Array<{ customType?: string; content?: string }>;
      continue?: boolean;
    };
    expect(result?.continue).toBe(true);
    const entry = result?.entries?.[0];
    expect(entry?.customType).toBe("memory-supplement");
    expect(entry?.content).toContain("WAL mode is enabled.");
    expect(entry?.content).toContain("Temporary claim awaiting verification.");

    const [second] = await h.emit("agent_before_settle", {
      type: "agent_before_settle",
    });
    expect(second).toBeUndefined();
  });
});

describe("automatic periodic checkup", () => {
  it("auto-arbitrates dominated conflicts and injects remaining findings once per interval", async () => {
    const h = harness();
    await h.emit("session_start", { type: "session_start" });
    await h.callTool("memory_upsert", {
      claim: "SQLite memory store lives locally.",
      keywords: "sqlite memory",
      links: "none",
      pinned: true,
    });
    await h.callTool("memory_upsert", {
      claim: "SQLite memory store lives locally in WAL.",
      keywords: "sqlite memory",
      links: "none",
    });
    await h.callTool("memory_upsert", {
      claim: "Orphan note kept for review.",
      keywords: "orphan",
      links: "none",
    });

    const [first] = await h.emit(
      "before_agent_start",
      beforeAgentStartEvent("zebra"),
    );
    const message = (first as { message?: { content: string } } | undefined)
      ?.message;
    expect(message?.content).toContain("<memory-checkup>");
    expect(message?.content).toContain("Auto-arbitrated 1 conflict(s)");
    expect(message?.content).toContain("#1 supersedes #2");
    expect(message?.content).toContain("1 orphan(s)");
    expect(message?.content).toContain("memory_doctor");

    const section = await h.callTool("memory_section", { id: 2 });
    expect(section.text).toContain("status: superseded");

    const [repeat] = await h.emit(
      "before_agent_start",
      beforeAgentStartEvent("zebra"),
    );
    expect(repeat).toBeUndefined();
  });

  it("respects PI_MEMORY_CHECKUP_HOURS=0 to disable automatic checkups", async () => {
    process.env.PI_MEMORY_CHECKUP_HOURS = "0";
    const h = harness();
    await h.emit("session_start", { type: "session_start" });
    await h.callTool("memory_upsert", {
      claim: "Orphan note kept for review.",
      keywords: "orphan",
      links: "none",
    });
    const [result] = await h.emit(
      "before_agent_start",
      beforeAgentStartEvent("zebra"),
    );
    expect(result).toBeUndefined();
  });
});

describe("embedding integration", () => {
  it("auto-recalls semantically related memories without lexical overlap", async () => {
    const embedder: TextEmbedder = {
      modelId: "fake-e5",
      dim: 4,
      async embed(texts) {
        return texts.map((text) => {
          if (text.startsWith("query: ")) {
            return Float32Array.from([1, 0, 0, 0]);
          }
          if (text.toLowerCase().includes("alpha")) {
            return Float32Array.from([1, 0, 0, 0]);
          }
          return Float32Array.from([0, 1, 0, 0]);
        });
      },
    };
    const h = harness({ loadEmbedder: async () => embedder });
    await h.emit("session_start", { type: "session_start" });
    const created = await h.callTool("memory_upsert", {
      claim: "Alpha deployment rule.",
      keywords: "alpha deploy",
      links: "none",
    });
    expect(created.text).toContain("Created memory #1");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const event = beforeAgentStartEvent("omega language");
    const [result] = await h.emit("before_agent_start", event);
    const message = (result as { message?: { content: string } } | undefined)
      ?.message;
    expect(message?.content).toContain("Alpha deployment rule.");

    const queried = await h.callTool("memory_query", {
      query: "omega language",
    });
    expect(queried.text).toContain("Alpha deployment rule.");
  });

  it("falls back to lexical recall when no embedder is available", async () => {
    const h = harness({ loadEmbedder: async () => null });
    await h.emit("session_start", { type: "session_start" });
    await h.callTool("memory_upsert", {
      claim: "SQLite memory store.",
      keywords: "sqlite memory",
      links: "none",
    });
    const [result] = await h.emit(
      "before_agent_start",
      beforeAgentStartEvent("sqlite memory"),
    );
    const message = (result as { message?: { content: string } } | undefined)
      ?.message;
    expect(message?.content).toContain("SQLite memory store.");
  });
});

describe("semantic dedupe, doctor diagnostics and recall feedback", () => {
  function alphaEmbedder(): TextEmbedder {
    return {
      modelId: "fake-e5",
      dim: 4,
      async embed(texts) {
        return texts.map((text) =>
          text.toLowerCase().includes("alpha")
            ? Float32Array.from([1, 0, 0, 0])
            : Float32Array.from([0, 1, 0, 0]),
        );
      },
    };
  }

  it("adds a semantic duplicate hint to the upsert receipt", async () => {
    const h = harness({ loadEmbedder: async () => alphaEmbedder() });
    await h.emit("session_start", { type: "session_start" });
    await h.callTool("memory_upsert", {
      claim: "Alpha deployment rule.",
      keywords: "alpha deploy",
      links: "none",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const second = await h.callTool("memory_upsert", {
      claim: "Alpha deployment variant.",
      keywords: "alpha variant",
      links: "none",
    });
    expect(second.text).toContain("语义相近记忆 #1");
    expect(
      (
        second.details.semantic_similar as Array<{ id: number; cosine: number }>
      )[0],
    ).toMatchObject({ id: 1, cosine: 1 });
  });

  it("reports embedding availability and coverage in memory_doctor", async () => {
    const h = harness({ loadEmbedder: async () => alphaEmbedder() });
    await h.emit("session_start", { type: "session_start" });
    await h.callTool("memory_upsert", {
      claim: "Alpha coverage rule.",
      keywords: "alpha",
      links: "none",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const report = await h.callTool("memory_doctor", {});
    expect(report.text).toContain(
      "embedding: model=fake-e5 status=ready | active=1 embedded=1 pending=0",
    );
    expect(report.details.embedding).toMatchObject({
      model: "fake-e5",
      ready: true,
      active: 1,
      embedded: 1,
      pending: 0,
    });

    const unavailable = harness({ loadEmbedder: async () => null });
    await unavailable.emit("session_start", { type: "session_start" });
    await unavailable.callTool("memory_upsert", {
      claim: "Uncovered rule.",
      keywords: "uncovered",
      links: "none",
    });
    const missing = await unavailable.callTool("memory_doctor", {});
    expect(missing.text).toContain("status=unavailable");
    expect(missing.details.embedding).toMatchObject({
      ready: false,
      active: 2,
      embedded: 0,
      pending: 2,
    });
  });

  it("logs query/auto recall and marks a hit touched after memory_touch", async () => {
    const h = harness({ loadEmbedder: async () => null });
    await h.emit("session_start", { type: "session_start" });
    await h.callTool("memory_upsert", {
      claim: "SQLite memory rule.",
      keywords: "sqlite memory",
      links: "none",
    });
    await h.emit("before_agent_start", beforeAgentStartEvent("sqlite memory"));
    await h.callTool("memory_query", { query: "sqlite memory" });
    await h.callTool("memory_touch", { id: 1 });
    const report = await h.callTool("memory_doctor", {});
    expect(report.details.recall).toEqual({
      total: 2,
      with_hits: 2,
      touched: 1,
    });
    expect(report.text).toContain("recall: logged=2 with_hits=2 touched=1");
  });
});
