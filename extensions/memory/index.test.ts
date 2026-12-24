import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "vitest";
import { createMemoryExtension, type MemoryExtensionDeps } from "./index.ts";
import type { MemoryRpc } from "./rpc.ts";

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
    details: Record<string, unknown>;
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

type RpcCall = { method: string; params: Record<string, unknown> };

function makeCtx(sessionId: string, cwd: string, notices: string[] = []) {
  return {
    cwd,
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      notify: (text: string) => {
        notices.push(text);
      },
    },
  };
}

function fakeRpc(
  table: Record<string, (params: Record<string, unknown>) => unknown>,
  calls: RpcCall[],
): MemoryRpc {
  return {
    async call<T = unknown>(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> {
      calls.push({ method, params });
      const handler = table[method];
      if (!handler) throw new Error(`unexpected rpc ${method}`);
      return (await handler(params)) as T;
    },
  };
}

function createHarness(rpc: MemoryRpc) {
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
  createMemoryExtension(pi as unknown as ExtensionAPI, {
    rpc,
  } satisfies MemoryExtensionDeps);
  const emit = async (name: string, event: unknown, notices: string[] = []) => {
    const results: unknown[] = [];
    for (const handler of handlers.get(name) ?? []) {
      results.push(
        await handler(event, makeCtx("session-a", "/work/proj", notices)),
      );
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
      makeCtx("session-a", "/work/proj"),
    );
    return {
      text: result.content.map((part) => part.text ?? "").join("\n"),
      details: result.details,
    };
  };
  return { handlers, tools, commands, sentMessages, emit, callTool };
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

beforeEach(() => {
  delete process.env.PI_MEMORY_DISABLED;
  delete process.env.PI_MEMORY_CHECKUP_HOURS;
  delete process.env.PI_MEMORY_AUTO_ARBITRATE;
  delete process.env.PI_MEMORY_PROVISIONAL_AGED_DAYS;
  delete process.env.PI_MEMORY_PROVISIONAL_ARCHIVE_DAYS;
  delete process.env.PI_MEMORY_PROVISIONAL_AUTO_ARCHIVE;
});

describe("extension registration", () => {
  it("registers the memory tools and the /memory command", () => {
    const calls: RpcCall[] = [];
    const h = createHarness(fakeRpc({}, calls));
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
    const h = createHarness(fakeRpc({}, []));
    expect(h.tools.size).toBe(0);
    expect(h.handlers.size).toBe(0);
  });
});

describe("tools over memory RPC", () => {
  it("forwards queries/updates with retrieved ids and tracked hits", async () => {
    const calls: RpcCall[] = [];
    const rpc = fakeRpc(
      {
        "ext.query": () => ({
          ok: true,
          text: "## memory_query",
          data: {
            tool: "memory_query",
            resultCount: 1,
            hits: [{ id: 7, claim: "规则", score: 1, confidence: 0.9 }],
          },
        }),
        "ext.upsert": () => ({
          ok: true,
          text: "Created memory #8",
          data: {
            tool: "memory_upsert",
            ok: true,
            action: "created",
            id: 8,
            claim: "新规则",
            base_hash: "b8",
            provisional: 0,
            notes: [],
          },
        }),
        "ext.section": (params) => ({
          ok: true,
          text: `## memory_section #${params.id}`,
          data: { tool: "memory_section", id: params.id, claim: "新规则" },
        }),
        "ext.touch": () => ({
          ok: true,
          text: "Touched memory #8",
          data: { tool: "memory_touch", id: 8 },
        }),
        "ext.hot": () => ({
          ok: true,
          text: "## memory_hot",
          data: { tool: "memory_hot", nodes: [{ id: 8 }] },
        }),
        "ext.doctor": () => ({
          ok: true,
          text: "## memory_doctor",
          data: { tool: "memory_doctor", totals: { orphans: 0 } },
        }),
        "ext.arbitrate": () => ({
          ok: true,
          text: "Arbitrated",
          data: { tool: "memory_arbitrate" },
        }),
        "ext.timeline": () => ({
          ok: true,
          text: "## memory_timeline",
          data: { tool: "memory_timeline" },
        }),
        "ext.embedPending": () => ({ count: 0 }),
      },
      calls,
    );
    const h = createHarness(rpc);
    const query = await h.callTool("memory_query", { query: "规则", limit: 3 });
    expect(query.text).toBe("## memory_query");
    expect(query.details.resultCount).toBe(1);
    expect(calls[0]).toEqual({
      method: "ext.query",
      params: { query: "规则", limit: 3, status: undefined, semantic: true },
    });

    const upsert = await h.callTool("memory_upsert", {
      claim: "新规则",
      keywords: ["rule"],
      links: "none",
    });
    expect(upsert.text).toBe("Created memory #8");
    const upsertCall = calls.find((call) => call.method === "ext.upsert");
    expect(upsertCall?.params).toMatchObject({
      claim: "新规则",
      keywords: ["rule"],
      links: "none",
      retrieved_ids: [7],
    });
    await h.callTool("memory_section", { id: 8 });
    await h.callTool("memory_touch", { id: 8 });
    await h.callTool("memory_hot", { limit: 5 });
    await h.callTool("memory_doctor", { stale_days: 30 });
    await h.callTool("memory_arbitrate", { winner_id: 8, loser_id: 7 });
    await h.callTool("memory_timeline", { id: 8, limit: 10 });
    expect(calls.map((call) => call.method)).toEqual([
      "ext.query",
      "ext.upsert",
      "ext.embedPending",
      "ext.section",
      "ext.touch",
      "ext.hot",
      "ext.doctor",
      "ext.arbitrate",
      "ext.timeline",
    ]);
    expect(calls[6]?.params).toMatchObject({
      stale_days: 30,
      provisional_aged_days: 7,
      provisional_archive_days: 30,
    });
  });

  it("reports RPC failures as structured tool errors", async () => {
    const h = createHarness({
      async call() {
        throw new Error("sidecar down");
      },
    });
    const result = await h.callTool("memory_query", { query: "x" });
    expect(result.text).toContain("sidecar down");
    expect(result.details.ok).toBe(false);
  });
});

describe("governance reminders", () => {
  it("tracks failed upserts and provisional claims for agent_before_settle", async () => {
    let upserts = 0;
    const calls: RpcCall[] = [];
    const rpc = fakeRpc(
      {
        "ext.upsert": () => {
          upserts += 1;
          if (upserts === 1) {
            return {
              ok: false,
              text: "⚠️ stale base_hash",
              data: {
                tool: "memory_upsert",
                ok: false,
                error: "stale base_hash",
              },
            };
          }
          return {
            ok: true,
            text: "Created memory #9",
            data: {
              tool: "memory_upsert",
              ok: true,
              action: "created",
              id: 9,
              claim: "临时结论",
              base_hash: "b9",
              provisional: 2,
              notes: [],
            },
          };
        },
        "ext.embedPending": () => ({ count: 0 }),
        "ext.recallForPrompt": () => ({ hits: [] }),
        "ext.maybeCheckup": () => ({ ran: false, pending_embeddings: false }),
        "ext.latestHandoff": () => ({ handoff: null }),
      },
      calls,
    );
    const h = createHarness(rpc);
    await h.callTool("memory_upsert", {
      claim: "失败命题",
      keywords: ["x"],
      links: "none",
    });
    const settled1 = (await h.emit("agent_before_settle", {
      type: "agent_before_settle",
    })) as Array<{
      entries?: Array<{ content: string }>;
    }>;
    const content1 = settled1[0]?.entries?.[0]?.content ?? "";
    expect(content1).toContain("失败命题");
    expect(content1).toContain("stale base_hash");
    const second = await h.emit("agent_before_settle", {
      type: "agent_before_settle",
    });
    expect(second[0]).toBeUndefined();

    await h.emit("before_agent_start", beforeAgentStartEvent("继续"));
    await h.callTool("memory_upsert", {
      claim: "临时结论",
      keywords: ["y"],
      links: "none",
    });
    const settled2 = (await h.emit("agent_before_settle", {
      type: "agent_before_settle",
    })) as Array<{
      entries?: Array<{ content: string }>;
    }>;
    expect(settled2[0]?.entries?.[0]?.content ?? "").toContain("#9 临时结论");
  });

  it("records RPC-level upsert failures for agent_before_settle", async () => {
    const calls: RpcCall[] = [];
    const h = createHarness({
      async call<T = unknown>(
        method: string,
        params: Record<string, unknown> = {},
      ): Promise<T> {
        calls.push({ method, params });
        if (method === "ext.upsert") throw new Error("sidecar down");
        return (await undefined) as T;
      },
    });
    const result = await h.callTool("memory_upsert", {
      claim: "RPC 失败命题",
      keywords: ["x"],
      links: "none",
    });
    expect(result.details).toMatchObject({
      tool: "memory_upsert",
      ok: false,
      error: "sidecar down",
    });
    const settled = (await h.emit("agent_before_settle", {
      type: "agent_before_settle",
    })) as Array<{ entries?: Array<{ content: string }> }>;
    expect(settled[0]?.entries?.[0]?.content ?? "").toContain("RPC 失败命题");
  });
});

describe("session hooks", () => {
  it("injects section, handoff, recall and checkup, and excludes just-recalled ids", async () => {
    process.env.PI_MEMORY_CHECKUP_HOURS = "24";
    const calls: RpcCall[] = [];
    const rpc = fakeRpc(
      {
        "ext.latestHandoff": () => ({
          handoff: { summary: "# Handoff\n- 上次结论" },
        }),
        "ext.recallForPrompt": () => ({
          hits: [
            {
              id: 3,
              claim: "跨会话规则",
              anchors: "skills/a.md",
              score: 0.9,
              confidence: 0.8,
            },
          ],
        }),
        "ext.maybeCheckup": () => ({
          ran: true,
          pending_embeddings: false,
          has_issues: true,
          text: "Remaining issues: 1 orphan",
        }),
        "ext.embedPending": () => ({ count: 0 }),
      },
      calls,
    );
    const h = createHarness(rpc);
    await h.emit("session_start", { type: "session_start", reason: "startup" });
    const event = beforeAgentStartEvent("这个规则是什么？");
    const results = (await h.emit("before_agent_start", event)) as Array<{
      message?: { content: string };
    }>;
    expect(event.systemPromptOptions.sections.memory).toContain(
      "Persistent memory is shared across sessions",
    );
    const content = results[0]?.message?.content ?? "";
    expect(content).toContain("<memory-handoff>");
    expect(content).toContain("跨会话规则");
    expect(content).toContain("<memory-checkup>");
    expect(
      calls.find((call) => call.method === "ext.recallForPrompt")?.params,
    ).toMatchObject({
      prompt: "这个规则是什么？",
      limit: 2,
      semantic: true,
      log: true,
    });

    await h.emit("before_agent_start", beforeAgentStartEvent("第二个问题"));
    const secondRecall = calls.filter(
      (call) => call.method === "ext.recallForPrompt",
    )[1];
    expect(secondRecall?.params.exclude_ids).toEqual([3]);
    const maybeCheckup = calls.find(
      (call) => call.method === "ext.maybeCheckup",
    );
    expect(maybeCheckup?.params).toMatchObject({
      checkup_hours: 24,
      auto_arbitrate: true,
      auto_archive_provisional: true,
      provisional_aged_days: 7,
      provisional_archive_days: 30,
    });
  });

  it("recalls with the plain user question when a skill wrapper is present", async () => {
    const calls: RpcCall[] = [];
    const rpc = fakeRpc(
      {
        "ext.recallForPrompt": () => ({ hits: [] }),
        "ext.maybeCheckup": () => ({ ran: false, pending_embeddings: false }),
      },
      calls,
    );
    const h = createHarness(rpc);
    await h.emit(
      "before_agent_start",
      beforeAgentStartEvent(
        '<skill name="retro" location="/repo/.pi/skills/retro/SKILL.md">\n# Retro\n正文\n</skill>\n\n没有召回记忆的原因是什么？',
      ),
    );
    expect(
      calls.find((call) => call.method === "ext.recallForPrompt")?.params,
    ).toMatchObject({ prompt: "没有召回记忆的原因是什么？", limit: 2 });
  });

  it("blocks or notifies on tool_call decisions", async () => {
    const calls: RpcCall[] = [];
    let decision: unknown = {
      action: "block",
      reason: "red line",
      redlineId: 1,
    };
    const rpc: MemoryRpc = {
      async call<T = unknown>(
        method: string,
        params: Record<string, unknown> = {},
      ): Promise<T> {
        calls.push({ method, params });
        return { decision } as T;
      },
    };
    const h = createHarness(rpc);
    const blocked = (await h.emit("tool_call", {
      type: "tool_call",
      toolName: "bash",
      input: { command: "rm -rf x" },
    })) as Array<{ block?: boolean; reason?: string }>;
    expect(blocked[0]).toEqual({ block: true, reason: "red line" });

    decision = { action: "notify", reason: "corrected twice", redlineId: 2 };
    const notified = (await h.emit("tool_call", {
      type: "tool_call",
      toolName: "bash",
      input: { command: "ls" },
    })) as Array<unknown>;
    expect(notified[0]).toBeUndefined();
    expect(h.sentMessages[0]?.message).toEqual({
      customType: "memory-correction",
      content: "corrected twice",
      display: false,
    });
    expect(calls[0]).toEqual({
      method: "ext.evaluateToolCall",
      params: { tool_name: "bash", input: { command: "rm -rf x" } },
    });
  });

  it("records compaction handoff through RPC and surfaces it next turn", async () => {
    const calls: RpcCall[] = [];
    const rpc = fakeRpc(
      {
        "ext.recordHandoff": (params) => {
          expect(Array.isArray(params.messages)).toBe(true);
          return { summary: "# Handoff\n- 修复边界" };
        },
        "ext.recallForPrompt": () => ({ hits: [] }),
        "ext.latestHandoff": () => ({ handoff: null }),
        "ext.embedPending": () => ({ count: 0 }),
      },
      calls,
    );
    const h = createHarness(rpc);
    await h.emit("session_before_compact", {
      type: "session_before_compact",
      preparation: {
        messagesToSummarize: [{ role: "user", content: "修复记忆边界" }],
        turnPrefixMessages: [],
      },
    });
    const results = (await h.emit(
      "before_agent_start",
      beforeAgentStartEvent("继续"),
    )) as Array<{
      message?: { content: string };
    }>;
    expect(results[0]?.message?.content ?? "").toContain("修复边界");
    expect(calls.some((call) => call.method === "ext.recordHandoff")).toBe(
      true,
    );
  });

  it("does not inject previous session handoff when latestHandoff fails", async () => {
    let failLatest = false;
    const calls: RpcCall[] = [];
    const rpc = fakeRpc(
      {
        "ext.latestHandoff": () => {
          if (failLatest) throw new Error("sidecar down");
          return { handoff: { summary: "旧会话 handoff" } };
        },
        "ext.recallForPrompt": () => ({ hits: [] }),
        "ext.maybeCheckup": () => ({ ran: false, pending_embeddings: false }),
        "ext.embedPending": () => ({ count: 0 }),
      },
      calls,
    );
    const h = createHarness(rpc);
    await h.emit("session_start", { type: "session_start" });
    failLatest = true;
    await h.emit("session_start", { type: "session_start" });
    const results = (await h.emit(
      "before_agent_start",
      beforeAgentStartEvent("新会话"),
    )) as Array<{ message?: { content: string } }>;
    expect(results[0]?.message?.content ?? "").not.toContain("旧会话 handoff");
  });

  it("ignores late latestHandoff result from a previous session epoch", async () => {
    const firstGate: { resolve: (value: unknown) => void } = {
      resolve: () => {},
    };
    let latestCalls = 0;
    const rpc: MemoryRpc = {
      async call<T = unknown>(
        method: string,
        _params: Record<string, unknown> = {},
      ): Promise<T> {
        if (method === "ext.latestHandoff") {
          latestCalls += 1;
          if (latestCalls === 1) {
            return (await new Promise<unknown>((resolve) => {
              firstGate.resolve = resolve;
            })) as T;
          }
          return { handoff: { summary: "新会话 handoff" } } as T;
        }
        if (method === "ext.recallForPrompt") return { hits: [] } as T;
        if (method === "ext.maybeCheckup") {
          return { ran: false, pending_embeddings: false } as T;
        }
        if (method === "ext.embedPending") return { count: 0 } as T;
        throw new Error(`unexpected rpc ${method}`);
      },
    };
    const h = createHarness(rpc);
    const firstStart = h.emit("session_start", { type: "session_start" });
    await Promise.resolve();
    await h.emit("session_start", { type: "session_start" });
    firstGate.resolve({ handoff: { summary: "旧会话 handoff" } });
    await firstStart;
    const results = (await h.emit(
      "before_agent_start",
      beforeAgentStartEvent("当前"),
    )) as Array<{ message?: { content: string } }>;
    const content = results[0]?.message?.content ?? "";
    expect(content).toContain("新会话 handoff");
    expect(content).not.toContain("旧会话 handoff");
  });

  it("clears pending compaction handoff on session_compact_failed", async () => {
    const calls: RpcCall[] = [];
    const rpc = fakeRpc(
      {
        "ext.recordHandoff": () => ({ summary: "压缩交接" }),
        "ext.recallForPrompt": () => ({ hits: [] }),
        "ext.embedPending": () => ({ count: 0 }),
      },
      calls,
    );
    const h = createHarness(rpc);
    await h.emit("session_before_compact", {
      type: "session_before_compact",
      preparation: { messagesToSummarize: [], turnPrefixMessages: [] },
    });
    await h.emit("session_compact_failed", { type: "session_compact_failed" });
    const results = (await h.emit(
      "before_agent_start",
      beforeAgentStartEvent("继续"),
    )) as Array<{ message?: { content: string } }>;
    expect(results[0]?.message?.content ?? "").not.toContain("压缩交接");
  });

  it("passes project_key and session_id to recordHandoff", async () => {
    const calls: RpcCall[] = [];
    const rpc = fakeRpc(
      {
        "ext.latestHandoff": () => ({ handoff: null }),
        "ext.recordHandoff": () => ({ summary: "交接" }),
        "ext.embedPending": () => ({ count: 0 }),
      },
      calls,
    );
    const h = createHarness(rpc);
    await h.emit("session_start", { type: "session_start" });
    await h.emit("session_before_compact", {
      type: "session_before_compact",
      preparation: { messagesToSummarize: [], turnPrefixMessages: [] },
    });
    const call = calls.find((item) => item.method === "ext.recordHandoff");
    expect(call?.params.session_id).toBe("session-a");
    expect(typeof call?.params.project_key).toBe("string");
    expect(call?.params.project_key).not.toBe("");
  });

  it("skips RPC for memory_* tool calls and allows other tools when RPC fails", async () => {
    let calls = 0;
    const h = createHarness({
      async call() {
        calls += 1;
        throw new Error("sidecar down");
      },
    });
    const skipped = (await h.emit("tool_call", {
      type: "tool_call",
      toolName: "memory_query",
      input: {},
    })) as Array<unknown>;
    expect(skipped[0]).toBeUndefined();
    expect(calls).toBe(0);
    const failed = (await h.emit("tool_call", {
      type: "tool_call",
      toolName: "bash",
      input: { command: "ls" },
    })) as Array<unknown>;
    expect(failed[0]).toBeUndefined();
    expect(calls).toBe(1);
  });
});

describe("embedding backfill", () => {
  it("retries a queued request when the in-flight backfill fails", async () => {
    let embedCalls = 0;
    let rejectFirst: (error: Error) => void = () => {};
    let signalFirst: () => void = () => {};
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve;
    });
    const rpc: MemoryRpc = {
      async call<T = unknown>(
        method: string,
        _params: Record<string, unknown> = {},
      ): Promise<T> {
        if (method === "ext.latestHandoff") return { handoff: null } as T;
        if (method === "ext.upsert") {
          return {
            ok: true,
            text: "Created memory #1",
            data: {
              tool: "memory_upsert",
              ok: true,
              id: 1,
              claim: "规则",
              base_hash: "h1",
              provisional: 0,
              notes: [],
            },
          } as T;
        }
        if (method === "ext.embedPending") {
          embedCalls += 1;
          if (embedCalls === 1) {
            signalFirst();
            return (await new Promise<never>((_resolve, reject) => {
              rejectFirst = reject;
            })) as T;
          }
          return { count: 0 } as T;
        }
        throw new Error(`unexpected rpc ${method}`);
      },
    };
    const h = createHarness(rpc);
    await h.emit("session_start", { type: "session_start" });
    await firstStarted;
    await h.callTool("memory_upsert", {
      claim: "规则",
      keywords: ["x"],
      links: "none",
    });
    rejectFirst(new Error("temporary failure"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(embedCalls).toBe(2);
  });
});

describe("/memory command", () => {
  it("lists, edits and deletes through RPC", async () => {
    const calls: RpcCall[] = [];
    const notices: string[] = [];
    const rpc = fakeRpc(
      {
        "ext.listNodes": () => ({
          nodes: [{ id: 1, status: "active", pinned: true, claim: "规则" }],
        }),
        "ext.editClaim": () => ({
          ok: true,
          text: "Updated memory #1",
          data: {},
        }),
        "ext.delete": () => ({
          ok: true,
          text: "Deleted memory #1: 规则",
          data: {},
        }),
        "ext.section": () => ({
          ok: true,
          text: "## memory_section #1",
          data: {},
        }),
        "ext.doctor": () => ({ ok: true, text: "## memory_doctor", data: {} }),
        "ext.embedPending": () => ({ count: 0 }),
      },
      calls,
    );
    const h = createHarness(rpc);
    const command = h.commands.get("memory");
    expect(command).toBeDefined();
    if (!command) return;
    const ctx = makeCtx("s", "/work", notices);
    await command.handler("list", ctx);
    await command.handler("show 1", ctx);
    await command.handler("edit 1 新规则", ctx);
    await command.handler("delete 1", ctx);
    await command.handler("doctor 30", ctx);
    await command.handler("embed", ctx);
    expect(notices.join("\n")).toContain("#1 [active, pinned] 规则");
    expect(notices.join("\n")).toContain("Updated memory #1");
    expect(notices.join("\n")).toContain("Deleted memory #1");
    expect(notices.join("\n")).toContain("Embedding pending memories");
    expect(calls.map((call) => call.method)).toEqual([
      "ext.listNodes",
      "ext.section",
      "ext.editClaim",
      "ext.delete",
      "ext.doctor",
      "ext.embedPending",
    ]);
  });
});
