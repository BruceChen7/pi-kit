/* biome-ignore-all lint/suspicious/noExplicitAny: test harness boundary for the ExtensionAPI fake */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SheetThread } from "./client.js";
import { DEFAULT_URL, readSheetConfig, writeSheetConfig } from "./config.js";
import { createSheetExtension } from "./index.js";
import { defaultLeasePath } from "./lease.js";
import { readDesignOwner, recordDesignOwner } from "./owner.js";

const tempDirs: string[] = [];

function tempConfigPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheet-inbox-"));
  tempDirs.push(dir);
  return path.join(dir, "sheet.json");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

type Usage = {
  designs: { id: string; name?: string }[];
  comments: Record<string, SheetThread[]>;
};

type Scheduled = {
  fn: () => void;
  ms: number;
  cancelled: boolean;
  cancel(): void;
};

function assigned(id: string, extra: Partial<SheetThread> = {}): SheetThread {
  return {
    id,
    body: "这里能展示图片吗？",
    author: "user",
    nodeLabel: "标题行",
    status: { kind: "assigned", agent: "pi" },
    messages: [{ id: `${id}_m1`, author: "user", body: "这里能展示图片吗？" }],
    ...extra,
  };
}

function sheetServer(
  usage: Usage,
  options: { fail?: () => Error | undefined } = {},
) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const fetchImpl = (async (
    _input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const body = JSON.parse(String(init?.body)) as {
      id: number;
      params: { name: string; arguments: Record<string, unknown> };
    };
    const failure = options.fail?.();
    if (failure) throw failure;
    const { name, arguments: args } = body.params;
    calls.push({ name, args });
    let payload: unknown;
    if (name === "listDesigns") payload = usage.designs;
    else if (name === "listComments") {
      payload = usage.comments[String(args.designId)] ?? [];
    } else throw new Error(`unexpected tool ${name}`);
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          isError: false,
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function harness(
  configFile: string,
  fetchImpl: typeof fetch,
  options: {
    now?: () => number;
    sessionId?: string;
    entries?: readonly unknown[];
  } = {},
) {
  const commands = new Map<string, any>();
  const events = new Map<string, (...args: any[]) => unknown>();
  const mcpServers: { name: string; config: Record<string, unknown> }[] = [];
  const sendUserMessage = vi.fn();
  const notify = vi.fn();
  const setStatus = vi.fn();
  const scheduled: Scheduled[] = [];
  const schedule = (fn: () => void, ms: number) => {
    const entry: Scheduled = {
      fn,
      ms,
      cancelled: false,
      cancel() {
        entry.cancelled = true;
      },
    };
    scheduled.push(entry);
    return { cancel: () => entry.cancel() };
  };
  const api = {
    registerCommand: (name: string, definition: any) =>
      commands.set(name, definition),
    registerMcpServer: (name: string, config: Record<string, unknown>) =>
      mcpServers.push({ name, config }),
    on: (event: string, handler: (...args: any[]) => unknown) =>
      events.set(event, handler),
    sendUserMessage,
  } as unknown as ExtensionAPI;
  let idle = true;
  const ctx = {
    ui: { notify, setStatus },
    isIdle: () => idle,
    cwd: "/tmp/sheet-test",
    sessionManager: {
      getSessionId: () => options.sessionId ?? "session-test",
      getEntries: () => options.entries ?? [],
    },
  };
  const ownerDir = path.join(path.dirname(configFile), "sheet-owners");
  createSheetExtension({
    configPath: () => configFile,
    leaseDir: () => path.dirname(configFile),
    ownerDir: () => ownerDir,
    fetchImpl,
    schedule,
    env: {},
    ...(options.now ? { now: options.now } : {}),
  })(api);
  return {
    commands,
    events,
    mcpServers,
    sendUserMessage,
    notify,
    setStatus,
    scheduled,
    ctx,
    ownerDir,
    setIdle: (value: boolean) => {
      idle = value;
    },
  };
}

type Harness = ReturnType<typeof harness>;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function startSession(h: Harness): Promise<void> {
  h.events.get("session_start")?.(
    { type: "session_start", reason: "startup" },
    h.ctx,
  );
  await settle();
}

async function runNextTick(h: Harness): Promise<void> {
  while (h.scheduled.length > 0 && h.scheduled[0]?.cancelled) {
    h.scheduled.shift();
  }
  const entry = h.scheduled.shift();
  if (!entry) throw new Error("no scheduled tick");
  entry.fn();
  await settle();
}

function writeInboxConfig(
  file: string,
  overrides: Partial<{ url: string; inbox: boolean; pollMs: number }> = {},
): void {
  writeSheetConfig(file, {
    url: "http://127.0.0.1:4100/mcp",
    inbox: true,
    pollMs: 1000,
    ...overrides,
  });
}

describe("sheet extension wiring", () => {
  it("registers the sheet MCP server and the /sheet command", () => {
    const file = tempConfigPath();
    writeInboxConfig(file, { url: "http://127.0.0.1:4999/mcp" });
    const h = harness(
      file,
      sheetServer({ designs: [], comments: {} }).fetchImpl,
    );
    expect(h.mcpServers).toEqual([
      {
        name: "sheet",
        config: {
          url: "http://127.0.0.1:4999/mcp",
          description: expect.stringContaining("Sheet"),
          exposure: "codemode",
        },
      },
    ]);
    expect([...h.commands.keys()]).toEqual(["sheet"]);
    expect(h.events.has("session_start")).toBe(true);
    expect(h.events.has("session_shutdown")).toBe(true);
  });

  it("falls back to the default MCP url when the config is invalid", () => {
    const file = tempConfigPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    const h = harness(
      file,
      sheetServer({ designs: [], comments: {} }).fetchImpl,
    );
    expect(h.mcpServers[0]?.config.url).toBe(DEFAULT_URL);
  });
});

describe("sheet inbox polling", () => {
  it("wakes the session for comments assigned to Pi", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const server = sheetServer({
      designs: [{ id: "design_1", name: "Collect" }],
      comments: { design_1: [assigned("comment_a")] },
    });
    const h = harness(file, server.fetchImpl);

    await startSession(h);

    expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
    const message = String(h.sendUserMessage.mock.calls[0]?.[0]);
    expect(message).toContain('design "Collect" (design_1)');
    expect(message).toContain("comment_a");
    expect(message).toContain("这里能展示图片吗？");
    expect(message).toContain('"commentIds": ["comment_a"]');
    expect(h.sendUserMessage.mock.calls[0]?.[1]).toBeUndefined();
    expect(server.calls).toEqual([
      { name: "listDesigns", args: {} },
      {
        name: "listComments",
        args: { designId: "design_1", status: "open" },
      },
    ]);
    expect(h.setStatus).toHaveBeenLastCalledWith(
      "sheet",
      "sheet inbox on · 1 designs",
    );
  });

  it("ignores threads assigned to other agents, open threads and live leases", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const now = 1_800_000_000_000;
    const server = sheetServer({
      designs: [{ id: "design_1" }],
      comments: {
        design_1: [
          assigned("comment_other", {
            status: { kind: "assigned", agent: "claude" },
          }),
          assigned("comment_open", { status: { kind: "open" } }),
          assigned("comment_working", {
            status: {
              kind: "working",
              agent: "Pi",
              assignedTo: "pi",
              expires: now + 10_000,
            },
          }),
        ],
      },
    });
    const h = harness(file, server.fetchImpl, { now: () => now });

    await startSession(h);

    expect(h.sendUserMessage).not.toHaveBeenCalled();
    expect(h.setStatus).toHaveBeenLastCalledWith(
      "sheet",
      "sheet inbox on · 1 designs",
    );
  });

  it("dedupes repeated polls until a new reply arrives", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const usage: Usage = {
      designs: [{ id: "design_1", name: "Collect" }],
      comments: { design_1: [assigned("comment_a")] },
    };
    const h = harness(file, sheetServer(usage).fetchImpl);

    await startSession(h);
    expect(h.sendUserMessage).toHaveBeenCalledTimes(1);

    await runNextTick(h);
    expect(h.sendUserMessage).toHaveBeenCalledTimes(1);

    usage.comments.design_1 = [
      assigned("comment_a", {
        messages: [
          { id: "comment_a_m1", author: "user", body: "这里能展示图片吗？" },
          {
            id: "comment_a_m2",
            author: "user",
            body: "补充一下：缩略图要圆角",
          },
        ],
      }),
    ];
    await runNextTick(h);

    expect(h.sendUserMessage).toHaveBeenCalledTimes(2);
    const second = String(h.sendUserMessage.mock.calls[1]?.[0]);
    expect(second).toContain("latest message from user");
    expect(second).toContain("补充一下：缩略图要圆角");
    expect(second).toContain('"commentIds": ["comment_a"]');
  });

  it("delivers as follow-ups while the session is busy and across multiple designs", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const server = sheetServer({
      designs: [
        { id: "design_1", name: "One" },
        { id: "design_2", name: "Two" },
      ],
      comments: {
        design_1: [assigned("comment_a")],
        design_2: [assigned("comment_b")],
      },
    });
    const h = harness(file, server.fetchImpl);
    h.setIdle(false);

    await startSession(h);

    expect(h.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(h.sendUserMessage.mock.calls[0]?.[1]).toEqual({
      deliverAs: "followUp",
    });
    expect(h.sendUserMessage.mock.calls[1]?.[1]).toEqual({
      deliverAs: "followUp",
    });
    expect(String(h.sendUserMessage.mock.calls[0]?.[0])).toContain("design_1");
    expect(String(h.sendUserMessage.mock.calls[1]?.[0])).toContain("design_2");
  });

  it("claims all members of a batch even when only one got a new reply", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const usage: Usage = {
      designs: [{ id: "design_1" }],
      comments: {
        design_1: [
          assigned("comment_a", {
            status: { kind: "assigned", agent: "pi", batchId: "review_1" },
          }),
          assigned("comment_b", {
            status: { kind: "assigned", agent: "pi", batchId: "review_1" },
          }),
        ],
      },
    };
    const h = harness(file, sheetServer(usage).fetchImpl);

    await startSession(h);
    expect(String(h.sendUserMessage.mock.calls[0]?.[0])).toContain(
      '"commentIds": ["comment_a","comment_b"]',
    );

    usage.comments.design_1 = [
      assigned("comment_a", {
        status: { kind: "assigned", agent: "pi", batchId: "review_1" },
        messages: [
          { id: "comment_a_m1", author: "user", body: "这里能展示图片吗？" },
          { id: "comment_a_m2", author: "user", body: "再加一张图" },
        ],
      }),
      assigned("comment_b", {
        status: { kind: "assigned", agent: "pi", batchId: "review_1" },
      }),
    ];
    await runNextTick(h);

    expect(h.sendUserMessage).toHaveBeenCalledTimes(2);
    const second = String(h.sendUserMessage.mock.calls[1]?.[0]);
    expect(second).toContain("latest message from user");
    expect(second).toContain('"commentIds": ["comment_a","comment_b"]');
  });

  it("reports offline and backs off without waking when Sheet is unreachable", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    let failing = true;
    const server = sheetServer(
      { designs: [{ id: "design_1" }], comments: {} },
      {
        fail: () =>
          failing
            ? new Error("connect ECONNREFUSED 127.0.0.1:4100")
            : undefined,
      },
    );
    const h = harness(file, server.fetchImpl);

    await startSession(h);

    expect(h.sendUserMessage).not.toHaveBeenCalled();
    expect(h.setStatus).toHaveBeenLastCalledWith(
      "sheet",
      "sheet inbox on · offline",
    );
    expect(h.scheduled[0]?.ms).toBe(2000);
    await h.commands.get("sheet").handler("status", h.ctx);
    expect(h.notify).toHaveBeenCalledWith(
      expect.stringContaining("offline (Sheet is not reachable"),
      "info",
    );

    failing = false;
    await runNextTick(h);
    expect(h.setStatus).toHaveBeenLastCalledWith(
      "sheet",
      "sheet inbox on · 1 designs",
    );
  });

  it("lets only one live session dispatch assignments and hands off on shutdown", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const usage: Usage = {
      designs: [{ id: "design_1", name: "Collect" }],
      comments: { design_1: [assigned("comment_a")] },
    };
    const server = sheetServer(usage);
    const leader = harness(file, server.fetchImpl);

    await startSession(leader);
    expect(leader.sendUserMessage).toHaveBeenCalledTimes(1);
    const callsAfterLeader = server.calls.length;

    const standby = harness(file, server.fetchImpl);
    await startSession(standby);
    expect(standby.sendUserMessage).not.toHaveBeenCalled();
    expect(standby.setStatus).toHaveBeenLastCalledWith(
      "sheet",
      "sheet inbox on · standby",
    );
    expect(server.calls).toHaveLength(callsAfterLeader);

    await runNextTick(standby);
    expect(standby.sendUserMessage).not.toHaveBeenCalled();
    expect(server.calls).toHaveLength(callsAfterLeader);

    leader.events.get("session_shutdown")?.({}, leader.ctx);
    await runNextTick(standby);

    expect(standby.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(String(standby.sendUserMessage.mock.calls[0]?.[0])).toContain(
      "comment_a",
    );
    expect(standby.setStatus).toHaveBeenLastCalledWith(
      "sheet",
      "sheet inbox on · 1 designs",
    );
  });

  it("takes over an expired lease left by another session", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const leasePath = defaultLeasePath(
      path.dirname(file),
      "http://127.0.0.1:4100/mcp",
    );
    fs.mkdirSync(path.dirname(leasePath), { recursive: true });
    fs.writeFileSync(
      leasePath,
      `${JSON.stringify({
        token: "expired",
        pid: process.pid,
        heartbeatAt: 1,
      })}\n`,
    );
    const server = sheetServer({
      designs: [{ id: "design_1" }],
      comments: { design_1: [assigned("comment_a")] },
    });
    const h = harness(file, server.fetchImpl);

    await startSession(h);

    expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(h.setStatus).toHaveBeenLastCalledWith(
      "sheet",
      "sheet inbox on · 1 designs",
    );
    expect(JSON.parse(fs.readFileSync(leasePath, "utf8")).token).not.toBe(
      "expired",
    );
  });

  it("drops to standby without polling when its lease is replaced", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const leasePath = defaultLeasePath(
      path.dirname(file),
      "http://127.0.0.1:4100/mcp",
    );
    const server = sheetServer({
      designs: [{ id: "design_1" }],
      comments: { design_1: [assigned("comment_a")] },
    });
    const h = harness(file, server.fetchImpl);
    await startSession(h);
    expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
    const callsBefore = server.calls.length;

    fs.writeFileSync(
      leasePath,
      `${JSON.stringify({
        token: "other-session",
        pid: process.pid,
        heartbeatAt: Date.now(),
      })}\n`,
    );
    await runNextTick(h);

    expect(server.calls).toHaveLength(callsBefore);
    expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(h.setStatus).toHaveBeenLastCalledWith(
      "sheet",
      "sheet inbox on · standby",
    );
  });

  it("does not send after its lease is replaced mid-poll", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const leasePath = defaultLeasePath(
      path.dirname(file),
      "http://127.0.0.1:4100/mcp",
    );
    const server = sheetServer({
      designs: [{ id: "design_1" }],
      comments: { design_1: [assigned("comment_a")] },
    });
    let replaced = false;
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = JSON.parse(String(init?.body)) as {
        params: { name: string };
      };
      const response = await server.fetchImpl(input, init);
      if (!replaced && body.params.name === "listComments") {
        replaced = true;
        fs.writeFileSync(
          leasePath,
          `${JSON.stringify({
            token: "other-session",
            pid: process.pid,
            heartbeatAt: Date.now(),
          })}\n`,
        );
      }
      return response;
    }) as typeof fetch;
    const h = harness(file, fetchImpl);

    await startSession(h);

    expect(replaced).toBe(true);
    expect(h.sendUserMessage).not.toHaveBeenCalled();
    expect(h.setStatus).toHaveBeenLastCalledWith(
      "sheet",
      "sheet inbox on · standby",
    );
  });

  it("retries renewal while a takeover guard is busy", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const leasePath = defaultLeasePath(
      path.dirname(file),
      "http://127.0.0.1:4100/mcp",
    );
    const server = sheetServer({
      designs: [{ id: "design_1" }],
      comments: { design_1: [assigned("comment_a")] },
    });
    const h = harness(file, server.fetchImpl);
    await startSession(h);
    const callsBefore = server.calls.length;

    fs.writeFileSync(
      `${leasePath}.takeover`,
      `${JSON.stringify({
        token: "busy-guard",
        pid: process.pid,
        at: Date.now(),
      })}\n`,
    );
    await runNextTick(h);

    expect(server.calls).toHaveLength(callsBefore);
    expect(h.setStatus).toHaveBeenLastCalledWith(
      "sheet",
      "sheet inbox on · 1 designs",
    );

    fs.unlinkSync(`${leasePath}.takeover`);
    await runNextTick(h);
    expect(server.calls.length).toBeGreaterThan(callsBefore);
  });

  it("releases the old URL lease and acquires the new one on inbox restart", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const server = sheetServer({
      designs: [{ id: "design_1" }],
      comments: {},
    });
    const h = harness(file, server.fetchImpl);
    await startSession(h);
    const leaseDir = path.dirname(file);
    const oldLease = defaultLeasePath(leaseDir, "http://127.0.0.1:4100/mcp");
    expect(fs.existsSync(oldLease)).toBe(true);

    writeInboxConfig(file, { url: "http://127.0.0.1:4101/mcp" });
    await h.commands.get("sheet").handler("inbox on", h.ctx);
    await settle();

    const newLease = defaultLeasePath(leaseDir, "http://127.0.0.1:4101/mcp");
    expect(fs.existsSync(oldLease)).toBe(false);
    expect(fs.existsSync(newLease)).toBe(true);
  });

  it("routes each design to the Pi session that authored it", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const ownerDir = path.join(path.dirname(file), "sheet-owners");
    const url = "http://127.0.0.1:4100/mcp";
    recordDesignOwner(ownerDir, url, {
      designId: "design_owned",
      sessionId: "session-owner",
      recordedAt: 1_000,
    });
    const server = sheetServer({
      designs: [
        { id: "design_owned", name: "Owned" },
        { id: "design_unowned", name: "Unowned" },
      ],
      comments: {
        design_owned: [assigned("comment_owned")],
        design_unowned: [assigned("comment_unowned")],
      },
    });

    const fallback = harness(file, server.fetchImpl, {
      sessionId: "session-fallback",
    });
    await startSession(fallback);
    expect(fallback.sendUserMessage).toHaveBeenCalledTimes(1);
    const fallbackMessage = String(fallback.sendUserMessage.mock.calls[0]?.[0]);
    expect(fallbackMessage).toContain("design_unowned");
    expect(fallbackMessage).not.toContain("design_owned");

    const owner = harness(file, server.fetchImpl, {
      sessionId: "session-owner",
    });
    await startSession(owner);
    expect(owner.sendUserMessage).toHaveBeenCalledTimes(1);
    const ownerMessage = String(owner.sendUserMessage.mock.calls[0]?.[0]);
    expect(ownerMessage).toContain("design_owned");
    expect(ownerMessage).not.toContain("design_unowned");
    expect(
      server.calls.filter(
        (call) =>
          call.name === "listComments" && call.args.designId === "design_owned",
      ),
    ).toHaveLength(1);
  });

  it("records ownership from Sheet tool results and backfills transcripts", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const server = sheetServer({ designs: [], comments: {} });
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
              arguments: { name: "Prototype" },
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
          content: [{ type: "text", text: '{"id":"design_owner"}' }],
          isError: false,
        },
      },
    ];
    const h = harness(file, server.fetchImpl, {
      sessionId: "session-a",
      entries,
    });

    const onToolResult = h.events.get("tool_result");
    onToolResult?.(
      {
        type: "tool_result",
        toolName: "mcp__sheet__writeHtml",
        toolCallId: "call_2",
        input: { designId: "design_live", html: "<div/>" },
        content: [],
        isError: false,
      },
      h.ctx,
    );
    expect(
      readDesignOwner(h.ownerDir, "http://127.0.0.1:4100/mcp", "design_live"),
    ).toMatchObject({ sessionId: "session-a" });

    await startSession(h);
    expect(
      readDesignOwner(h.ownerDir, "http://127.0.0.1:4100/mcp", "design_owner"),
    ).toMatchObject({ sessionId: "session-a" });
  });

  it("backfilled ownership routes assignments only to the owner session", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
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
              arguments: { name: "Prototype" },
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
          content: [{ type: "text", text: '{"id":"design_owner"}' }],
          isError: false,
        },
      },
    ];
    const server = sheetServer({
      designs: [{ id: "design_owner" }],
      comments: { design_owner: [assigned("comment_a")] },
    });
    const owner = harness(file, server.fetchImpl, {
      sessionId: "session-a",
      entries,
    });
    await startSession(owner);
    expect(owner.sendUserMessage).toHaveBeenCalledTimes(1);

    const other = harness(file, server.fetchImpl, {
      sessionId: "session-b",
    });
    await startSession(other);
    expect(other.sendUserMessage).not.toHaveBeenCalled();
    expect(other.setStatus).toHaveBeenLastCalledWith(
      "sheet",
      "sheet inbox on · standby",
    );
  });

  it("stops polling on session shutdown", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const h = harness(
      file,
      sheetServer({ designs: [], comments: {} }).fetchImpl,
    );
    await startSession(h);
    expect(h.scheduled.filter((entry) => !entry.cancelled)).toHaveLength(1);

    h.events.get("session_shutdown")?.({}, h.ctx);

    expect(h.scheduled.every((entry) => entry.cancelled)).toBe(true);
  });

  it("ignores a poll that finishes after the inbox was turned off", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = JSON.parse(String(init?.body)) as {
        id: number;
        params: { name: string };
      };
      await gate;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [{ type: "text", text: JSON.stringify([]) }],
            isError: false,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const h = harness(file, fetchImpl);

    h.events.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      h.ctx,
    );
    await settle();
    await h.commands.get("sheet").handler("inbox off", h.ctx);
    expect(h.setStatus).toHaveBeenLastCalledWith("sheet", undefined);
    const callsAfterOff = h.setStatus.mock.calls.length;

    release?.();
    await settle();

    expect(h.setStatus).toHaveBeenCalledTimes(callsAfterOff);
    expect(h.sendUserMessage).not.toHaveBeenCalled();
    expect(h.scheduled.every((entry) => entry.cancelled)).toBe(true);
  });

  it("ignores a late failure from a stopped loop", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    let fail: ((error: Error) => void) | undefined;
    const fetchImpl = (async () => {
      await new Promise<void>((_resolve, reject) => {
        fail = reject;
      });
      throw new Error("unreachable");
    }) as typeof fetch;
    const h = harness(file, fetchImpl);

    h.events.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      h.ctx,
    );
    await settle();
    await h.commands.get("sheet").handler("inbox off", h.ctx);
    const callsAfterOff = h.setStatus.mock.calls.length;

    fail?.(new Error("late failure"));
    await settle();

    expect(h.setStatus).toHaveBeenCalledTimes(callsAfterOff);
    expect(h.scheduled.every((entry) => entry.cancelled)).toBe(true);
  });
});

describe("/sheet command", () => {
  it("reports status and toggles the inbox with persistence", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const h = harness(
      file,
      sheetServer({
        designs: [{ id: "design_1" }],
        comments: {},
      }).fetchImpl,
    );
    const command = h.commands.get("sheet");
    expect(command.getArgumentCompletions("in")).toEqual([
      { value: "inbox", label: "inbox" },
    ]);

    await startSession(h);
    await command.handler("status", h.ctx);
    expect(h.notify).toHaveBeenLastCalledWith(
      "sheet http://127.0.0.1:4100/mcp · inbox on · 1 designs",
      "info",
    );

    await command.handler("inbox off", h.ctx);
    expect(h.notify).toHaveBeenLastCalledWith("sheet inbox off", "info");
    expect(h.setStatus).toHaveBeenLastCalledWith("sheet", undefined);
    const off = readSheetConfig(file, {});
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.config.inbox).toBe(false);
    expect(h.scheduled.every((entry) => entry.cancelled)).toBe(true);

    await command.handler("status", h.ctx);
    expect(h.notify).toHaveBeenLastCalledWith(
      "sheet http://127.0.0.1:4100/mcp · inbox off",
      "info",
    );

    await command.handler("inbox on", h.ctx);
    await settle();
    expect(h.notify).toHaveBeenLastCalledWith("sheet inbox on", "info");
    const on = readSheetConfig(file, {});
    expect(on.ok).toBe(true);
    if (on.ok) expect(on.config.inbox).toBe(true);
    expect(h.scheduled.some((entry) => !entry.cancelled)).toBe(true);
  });

  it("explains usage for bad subcommands and invalid config", async () => {
    const file = tempConfigPath();
    writeInboxConfig(file);
    const h = harness(
      file,
      sheetServer({ designs: [], comments: {} }).fetchImpl,
    );
    const command = h.commands.get("sheet");

    await command.handler("bogus", h.ctx);
    expect(h.notify).toHaveBeenLastCalledWith(
      "usage: /sheet <status | inbox <on|off>>",
      "warning",
    );
    await command.handler("inbox", h.ctx);
    expect(h.notify).toHaveBeenLastCalledWith(
      "usage: /sheet inbox <on|off>",
      "warning",
    );

    fs.writeFileSync(file, "{ not json");
    await command.handler("status", h.ctx);
    expect(h.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("invalid JSON"),
      "error",
    );
  });

  it("warns once on session_start when the config is unreadable", async () => {
    const file = tempConfigPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    const server = sheetServer({ designs: [], comments: {} });
    const h = harness(file, server.fetchImpl);

    await startSession(h);

    expect(h.notify).toHaveBeenCalledWith(
      expect.stringContaining("invalid JSON"),
      "warning",
    );
    expect(server.calls).toHaveLength(0);
    expect(h.sendUserMessage).not.toHaveBeenCalled();
  });
});
