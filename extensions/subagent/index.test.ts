/* biome-ignore-all lint/suspicious/noExplicitAny: pi session/loader 的测试替身必须是 any。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loaderOptions = vi.hoisted(() => [] as any[]);

vi.mock("@earendil-works/pi-coding-agent", () => ({
  createAgentSession: vi.fn(),
  createCodemodeExtension: () => ({ name: "codemode" }),
  createMcpExtension: () => ({ name: "mcp" }),
  DefaultResourceLoader: class {
    options: any;
    constructor(options: any) {
      this.options = options;
      loaderOptions.push(options);
    }
    async reload(): Promise<void> {}
  },
  getAgentDir: () => "/agent",
  SessionManager: { inMemory: () => ({ kind: "in-memory" }) },
}));

const { createAgentSession } = await import("@earendil-works/pi-coding-agent");
const { registerSubagent } = await import("./index.js");
const { FOREGROUND_DETACH_MS } = await import("./core.ts");
const { PLAN_MODE_BADGE_CHANNEL, PLAN_MODE_STATUS_OWNER_CHANNEL } =
  await import("../shared/internal-events.ts");

type FakeSession = {
  messages: unknown[];
  bindExtensions: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  steer: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  setModel?: ReturnType<typeof vi.fn>;
  model?: { provider: string; id: string };
  getSessionStats?: ReturnType<typeof vi.fn>;
};

const makeSession = (
  text: string,
  options: { hang?: boolean } = {},
): FakeSession => {
  const session: FakeSession = {
    messages: [],
    model: { provider: "test-provider", id: "test-model" },
    getSessionStats: vi.fn(() => ({
      tokens: {
        input: 120,
        output: 30,
        cacheRead: 0,
        cacheWrite: 0,
        total: 150,
      },
      cost: 0.125,
    })),
    prompt: vi.fn(async () => {
      if (options.hang) await new Promise(() => undefined);
      session.messages.push({
        role: "assistant",
        content: [{ type: "text", text }],
      });
    }),
    subscribe: vi.fn(() => () => undefined),
    dispose: vi.fn(),
    steer: vi.fn(async () => "queued"),
    abort: vi.fn(async () => undefined),
    bindExtensions: vi.fn(async () => undefined),
  };
  return session;
};

type FakePi = {
  appendEntry: ReturnType<typeof vi.fn>;
  appendUsage: ReturnType<typeof vi.fn>;
  registerTool: ReturnType<typeof vi.fn>;
  registerCommand: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  getActiveTools: ReturnType<typeof vi.fn>;
  getAllTools: ReturnType<typeof vi.fn>;
  events: { emit: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
};

const makePi = (): { pi: FakePi; tools: any[] } => {
  const tools: any[] = [];
  const pi: FakePi = {
    appendEntry: vi.fn(),
    appendUsage: vi.fn(),
    registerTool: vi.fn((tool) => tools.push(tool)),
    registerCommand: vi.fn(),
    on: vi.fn(),
    sendMessage: vi.fn(),
    getActiveTools: vi.fn(() => ["read", "bash"]),
    getAllTools: vi.fn(() => [{ name: "read" }]),
    events: { emit: vi.fn(), on: vi.fn() },
  };
  lastRegisteredTools = tools;
  return { pi, tools };
};

/** 宿主一定提供 theme；假的 ui 也必须带上，否则 TUI 分支会去读 undefined。 */
const testTheme = { fg: (_tone: string, text: string) => text };

const makeCtx = (over: Record<string, unknown> = {}) => ({
  cwd: "/repo",
  model: { id: "parent-model" },
  thinkingLevel: "max",
  modelRegistry: { find: () => undefined },
  mode: "tui",
  hasUI: true,
  ui: { setWidget: vi.fn(), theme: testTheme },
  ...over,
});

const call = (
  tool: any,
  params: Record<string, unknown>,
  ctx: Record<string, unknown>,
) => tool.execute("call-1", params, undefined, undefined, ctx);

let lastRegisteredTools: any[] = [];
const waitTool = (tools: any[] = lastRegisteredTools) => {
  const tool = tools.find((candidate) => candidate.name === "subagent_wait");
  if (!tool) throw new Error("subagent_wait is not registered");
  return tool;
};

const subagentCommand = (pi: FakePi) =>
  pi.registerCommand.mock.calls.find(([name]) => name === "subagent")?.[1];

beforeEach(() => {
  vi.mocked(createAgentSession).mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("subagent tool registration", () => {
  it("registers the lifecycle tool and a separate model-only wait tool", () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "subagent",
      "subagent_wait",
    ]);
    expect(tools[0].name).toBe("subagent");
    expect(tools[0].label).toBe("Subagent");
    expect(waitTool(tools).exposure).toBe("model-only");
  });

  it("keeps wait and doctor out of the lifecycle tool", () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    const action = tools[0].parameters.properties.action;
    expect(action.anyOf ?? action.enum).toBeDefined();
    expect(JSON.stringify(tools[0].parameters)).not.toContain('"wait"');
    expect(JSON.stringify(tools[0].parameters)).not.toContain('"doctor"');
  });

  it("keeps the task required by refusing a run without one", async () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    await expect(call(tools[0], { action: "run" }, makeCtx())).rejects.toThrow(
      "run requires task",
    );
  });

  it("rejects an unknown action instead of falling through to run", async () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    await expect(
      call(tools[0], { action: "stop-all", task: "x" }, makeCtx()),
    ).rejects.toThrow('unknown action "stop-all"');
  });

  it("names the available agents when asked for an unknown one", async () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    // 用 contains 而不是整串匹配：可用列表还包含用户目录里安装的 profile，
    // 断言全量集合会把测试绑到跑测试这台机器的 ~/.pi/agent/agents 上。
    const error = (await call(
      tools[0],
      { action: "run", agent: "ghost", task: "x" },
      makeCtx(),
    ).catch((thrown: unknown) => thrown)) as Error;

    expect(error.message).toContain('unknown agent "ghost". Available:');
    for (const builtin of ["explore", "general", "reviewer"]) {
      expect(error.message).toContain(builtin);
    }
  });
});

describe("foreground run", () => {
  it("returns the child's final message as the tool result", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("auth lives in auth.ts"),
    } as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    const result = await call(
      tools[0],
      {
        action: "run",
        agent: "explore",
        task: "where is auth",
        background: false,
      },
      makeCtx(),
    );

    expect(result.content[0].text).toBe("auth lives in auth.ts");
    expect(result.structuredContent.status).toBe("done");
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("records the child's usage on the parent session", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("done"),
    } as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    const result = await call(
      tools[0],
      { action: "run", agent: "explore", task: "x", background: false },
      makeCtx(),
    );

    expect(pi.appendUsage).toHaveBeenCalledTimes(1);
    const [record] = pi.appendUsage.mock.calls[0];
    expect(record).toMatchObject({
      kind: "subagent",
      provider: "test-provider",
      model: "test-model",
      usage: { totalTokens: 150, cost: { total: 0.125 } },
    });
    expect(record.note).toContain("explore");
    expect(record.note).toContain(result.structuredContent.runId);
  });

  it("records usage for a failed run that had already spent tokens", async () => {
    const session = makeSession("never settles");
    session.prompt = vi.fn(async () => {
      throw new Error("provider exploded");
    });
    vi.mocked(createAgentSession).mockResolvedValue({
      session,
    } as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    const result = await call(
      tools[0],
      { action: "run", agent: "explore", task: "x", background: false },
      makeCtx(),
    ).catch((thrown: unknown) => thrown as Error);

    expect(result.message).toContain("provider exploded");
    expect(pi.appendUsage).toHaveBeenCalledTimes(1);
  });

  it("does not record an empty usage entry when the child never ran", async () => {
    const session = makeSession("done");
    session.getSessionStats = vi.fn(() => ({
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      cost: 0,
    }));
    vi.mocked(createAgentSession).mockResolvedValue({
      session,
    } as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    await call(
      tools[0],
      { action: "run", agent: "explore", task: "x", background: false },
      makeCtx(),
    );

    expect(pi.appendUsage).not.toHaveBeenCalled();
  });

  it("surfaces a boot failure as a failed run", async () => {
    vi.mocked(createAgentSession).mockRejectedValue(
      new Error("no auth for provider"),
    );
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    await expect(
      call(
        tools[0],
        { action: "run", agent: "explore", task: "x", background: false },
        makeCtx(),
      ),
    ).rejects.toThrow("no auth for provider");
  });
});

describe("progress while a foreground child is silent", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const slowTool = () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("unreachable", { hang: true }),
    } as never);
    const { pi, tools } = makePi();
    return { runtime: registerSubagent(pi as never), tool: tools[0] };
  };

  it("pushes an update every tick and freezes once the run stops", async () => {
    vi.useFakeTimers();
    const { runtime, tool } = slowTool();
    const ui = { setWidget: vi.fn(), setStatus: vi.fn(), theme: testTheme };
    const onUpdate = vi.fn();

    void tool.execute(
      "call-1",
      { action: "run", agent: "explore", task: "slow", background: false },
      undefined,
      onUpdate,
      makeCtx({ ui }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(runtime.readState().runs).toHaveLength(1));

    await vi.advanceTimersByTimeAsync(32_000);

    expect(onUpdate.mock.calls.length).toBeGreaterThanOrEqual(3);
    const last = onUpdate.mock.calls.at(-1)?.[0];
    expect(last.content[0].text).toContain("quiet");
    expect(ui.setStatus).toHaveBeenCalled();

    runtime.stopRun(runtime.readState().runs[0].runId);
    await vi.advanceTimersByTimeAsync(0);
    const frozen = onUpdate.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(onUpdate.mock.calls.length).toBe(frozen);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps updating when the host has no footer status", async () => {
    vi.useFakeTimers();
    const { runtime, tool } = slowTool();
    const onUpdate = vi.fn();

    void tool.execute(
      "call-1",
      { action: "run", agent: "explore", task: "slow", background: false },
      undefined,
      onUpdate,
      makeCtx(),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(runtime.readState().runs).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(4000);

    expect(onUpdate).toHaveBeenCalled();
    runtime.stopRun(runtime.readState().runs[0].runId);
  });

  it("detaches a foreground run after the budget and hands the turn back", async () => {
    vi.useFakeTimers();
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("unreachable", { hang: true }),
    } as never);
    const { pi, tools } = makePi();
    const runtime = registerSubagent(pi as never);
    const ui = {
      setWidget: vi.fn(),
      setStatus: vi.fn(),
      notify: vi.fn(),
      theme: testTheme,
    };

    const pending = tools[0].execute(
      "call-1",
      { action: "run", agent: "explore", task: "slow", background: false },
      undefined,
      undefined,
      makeCtx({ ui }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(runtime.readState().runs).toHaveLength(1));

    await vi.advanceTimersByTimeAsync(FOREGROUND_DETACH_MS + 1_000);
    const result = await pending;

    expect(result.structuredContent.detached).toBe(true);
    expect(result.structuredContent.elapsedMs).toBeGreaterThanOrEqual(
      FOREGROUND_DETACH_MS,
    );
    expect(result.content[0].text).toContain("still running after");
    expect(result.content[0].text).toContain("Do not re-run");
    expect(runtime.readState().runs[0].background).toBe(true);
    expect(ui.notify).toHaveBeenCalled();

    // 结果不能丢：停掉之后仍走后台投递。
    runtime.stopRun(runtime.readState().runs[0].runId);
    await vi.advanceTimersByTimeAsync(0);
    expect(pi.sendMessage).toHaveBeenCalled();
  });
});

describe("widget shape per host", () => {
  const admitThree = async () => {
    vi.mocked(createAgentSession).mockImplementation((async () => ({
      session: makeSession("never", { hang: true }),
    })) as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);
    const ui = { setWidget: vi.fn(), setStatus: vi.fn(), theme: testTheme };
    const ctx = { cwd: "/repo", mode: "rpc", hasUI: true, ui };
    for (const id of ["a1", "a2", "a3"]) {
      await call(tools[0], { action: "run", agent: "explore", task: id }, ctx);
    }
    const widgets = ui.setWidget.mock.calls.filter(
      ([key]) => key === "subagent",
    );
    return { ui, widget: widgets.at(-1)?.[1] as string[] | undefined };
  };

  it("lists every run when the host has no line limit", async () => {
    const { widget } = await admitThree();

    expect(widget).toHaveLength(4);
    expect(widget?.[0]).not.toContain("more");
  });
});

/**
 * plan-mode 会把自己渲染成唯一的状态面：subagent 广播文本，然后在被接管时
 * 清掉自己的 footer 段，避免同一个计数出现两次。
 */
describe("plan-mode 接管 footer", () => {
  const admitThree = async () => {
    vi.mocked(createAgentSession).mockImplementation((async () => ({
      session: makeSession("never", { hang: true }),
    })) as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);
    const ui = { setWidget: vi.fn(), setStatus: vi.fn(), theme: testTheme };
    const ctx = { cwd: "/repo", mode: "rpc", hasUI: true, ui };
    for (const id of ["a1", "a2", "a3"]) {
      await call(tools[0], { action: "run", agent: "explore", task: id }, ctx);
    }
    return { pi, ui };
  };

  const badgePayloads = (pi: ReturnType<typeof makePi>["pi"]) =>
    pi.events.emit.mock.calls
      .filter(([channel]) => channel === PLAN_MODE_BADGE_CHANNEL)
      .map(
        ([, event]) => (event as { payload: Record<string, unknown> }).payload,
      );

  const ownerHandler = (pi: ReturnType<typeof makePi>["pi"]) =>
    pi.events.on.mock.calls.find(
      ([channel]) => channel === PLAN_MODE_STATUS_OWNER_CHANNEL,
    )?.[1] as (payload: unknown) => void;

  it("broadcasts the run count for plan-mode to render", async () => {
    const { pi } = await admitThree();

    expect(badgePayloads(pi).at(-1)).toMatchObject({
      type: "plan-mode.badge",
      cwd: "/repo",
      key: "subagent",
      text: "subagent 3 running, 0 queued",
    });
  });

  it("yields its footer while plan-mode owns the surface and restores it on release", async () => {
    const { pi, ui } = await admitThree();
    expect(ui.setStatus).toHaveBeenLastCalledWith(
      "subagent",
      "subagent 3 running, 0 queued",
    );

    ownerHandler(pi)({ type: "plan-mode.status-owner", active: true });
    expect(ui.setStatus).toHaveBeenLastCalledWith("subagent", undefined);

    ownerHandler(pi)({ type: "plan-mode.status-owner", active: false });
    expect(ui.setStatus).toHaveBeenLastCalledWith(
      "subagent",
      "subagent 3 running, 0 queued",
    );
  });

  it("ignores repeated ownership notices", async () => {
    const { pi, ui } = await admitThree();
    ownerHandler(pi)({ type: "plan-mode.status-owner", active: true });
    const afterClaim = ui.setStatus.mock.calls.length;

    ownerHandler(pi)({ type: "plan-mode.status-owner", active: true });

    expect(ui.setStatus.mock.calls.length).toBe(afterClaim);
  });

  it("yields the footer on the same publish when plan-mode claims synchronously", async () => {
    vi.mocked(createAgentSession).mockImplementation((async () => ({
      session: makeSession("never", { hang: true }),
    })) as never);
    const { pi, tools } = makePi();
    // 真事件总线：plan-mode 的接管发生在 subagent 正在刷新的那一刻（同步回环）。
    const handlers = new Map<string, Array<(payload: unknown) => void>>();
    const bus = {
      emit: (channel: string, payload: unknown) => {
        for (const handler of handlers.get(channel) ?? []) handler(payload);
      },
      on: (channel: string, handler: (payload: unknown) => void) => {
        handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
        return () => {};
      },
    };
    (pi as any).events = bus;
    bus.on(PLAN_MODE_BADGE_CHANNEL, (payload) => {
      const text = (payload as { text: string | null }).text;
      bus.emit(PLAN_MODE_STATUS_OWNER_CHANNEL, {
        type: "plan-mode.status-owner",
        active: text !== null,
      });
    });
    registerSubagent(pi as never);
    const ui = { setWidget: vi.fn(), setStatus: vi.fn(), theme: testTheme };
    const ctx = { cwd: "/repo", mode: "rpc", hasUI: true, ui };

    await call(tools[0], { action: "run", agent: "explore", task: "a1" }, ctx);

    expect(ui.setStatus).toHaveBeenLastCalledWith("subagent", undefined);
  });
});

describe("background run", () => {
  it("delivers the result once with triggerTurn", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("3 directories"),
    } as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    const result = await call(
      tools[0],
      { action: "run", agent: "explore", task: "count dirs" },
      makeCtx(),
    );

    // 后台调用是「已受理」，不是「已完成」：终态只在 deliver 之后出现。
    expect(result.structuredContent.status).toBeNull();
    expect(result.structuredContent.runId).toBeTypeOf("string");
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1));

    const [message, options] = pi.sendMessage.mock.calls[0];
    expect(options).toEqual({ triggerTurn: true });
    expect(message.content[0].text).toContain("3 directories");
    expect(message.details).toMatchObject({ agent: "explore", status: "done" });
  });
});

describe("wait", () => {
  /** 手动放行的子会话：wait 的契约是「什么时候终态」，必须由测试控制。 */
  const gated = (text: string) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = makeSession(text);
    session.prompt = vi.fn(async () => {
      await gate;
      session.messages.push({
        role: "assistant",
        content: [{ type: "text", text }],
      });
    });
    return { session, release: () => release() };
  };

  const callWithSignal = (
    tool: any,
    params: Record<string, unknown>,
    ctx: Record<string, unknown>,
    signal: AbortSignal,
  ) => tool.execute("call-1", params, signal, undefined, ctx);

  const startBackground = async (text: string) => {
    const gate = gated(text);
    vi.mocked(createAgentSession).mockImplementation((async () => ({
      session: gate.session,
    })) as never);
    const { pi, tools } = makePi();
    const runtime = registerSubagent(pi as never);

    const started = await call(
      tools[0],
      { action: "run", agent: "explore", task: "count dirs" },
      makeCtx(),
    );
    // 等 launch 真拿到会话再返回，否则未完成的 launch 会把这次调用算进下一个测试。
    await vi.waitFor(() =>
      expect(vi.mocked(createAgentSession)).toHaveBeenCalledTimes(1),
    );
    return {
      pi,
      runtime,
      tool: tools[0],
      wait: waitTool(tools),
      runId: started.structuredContent.runId as string,
      release: gate.release,
    };
  };

  it("returns the child's text instead of making the caller poll", async () => {
    const { runId, release } = await startBackground("3 directories");

    const waiting = call(waitTool(), { runIds: [runId] }, makeCtx());
    release();
    const result = await waiting;

    expect(result.content[0].text).toContain("3 directories");
    expect(result.structuredContent).toMatchObject({
      timedOut: false,
      runs: [
        { runId, agent: "explore", status: "done", text: "3 directories" },
      ],
    });
  });

  it("does not repeat a result already delivered as a message", async () => {
    const { pi, runId, release } = await startBackground("delivered once");
    release();
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalled());
    const injectedText = (pi.sendMessage.mock.calls[0][0] as any).content[0]
      .text as string;
    expect(injectedText).toContain("delivered once");

    const result = await call(waitTool(), { runIds: [runId] }, makeCtx());

    expect(result.content[0].text).toContain("already delivered");
    expect(result.content[0].text).not.toContain("delivered once");
    expect(result.structuredContent.runs[0].text).toContain(
      "already delivered",
    );
  });

  it("waits for every active run when no ids are given", async () => {
    const gate = gated("both done");
    vi.mocked(createAgentSession).mockImplementation((async () => ({
      session: gate.session,
    })) as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    await call(tools[0], { action: "run", task: "a" }, makeCtx());
    await call(tools[0], { action: "run", task: "b" }, makeCtx());
    await vi.waitFor(() =>
      expect(vi.mocked(createAgentSession)).toHaveBeenCalledTimes(2),
    );

    const waiting = call(waitTool(), {}, makeCtx());
    gate.release();
    const result = await waiting;

    expect(result.structuredContent.runs).toHaveLength(2);
    expect(
      result.structuredContent.runs.every(
        (run: { status: string }) => run.status === "done",
      ),
    ).toBe(true);
  });

  it("returns immediately when there is nothing active", async () => {
    const { pi } = makePi();
    registerSubagent(pi as never);

    const result = await call(waitTool(), {}, makeCtx());

    expect(result.content[0].text).toBe("no subagent runs to wait for");
    expect(result.structuredContent.runs).toEqual([]);
  });

  it("returns the same result when called twice on one run", async () => {
    const { runId, release } = await startBackground("settled once");
    release();

    const first = await call(waitTool(), { runIds: [runId] }, makeCtx());
    const second = await call(waitTool(), { runIds: [runId] }, makeCtx());

    expect(second.structuredContent).toEqual(first.structuredContent);
  });

  it("names the unknown id instead of hanging on it", async () => {
    const { pi } = makePi();
    registerSubagent(pi as never);

    await expect(
      call(waitTool(), { runIds: ["nope"] }, makeCtx()),
    ).rejects.toThrow('unknown run "nope"');
  });

  it("reports partial progress when the timeout fires first", async () => {
    const { runId, release } = await startBackground("too late");

    const result = await call(
      waitTool(),
      { runIds: [runId], timeoutMs: 5 },
      makeCtx(),
    );

    expect(result.structuredContent.timedOut).toBe(true);
    expect(result.structuredContent.runs[0]).toMatchObject({
      runId,
      status: "running",
      text: "",
    });
    expect(result.content[0].text).toContain("0/1 settled");
    release();
  });

  it("does not re-trigger a turn after wait returned the result", async () => {
    const { pi, runtime, runId, release } =
      await startBackground("3 directories");

    const waiting = call(waitTool(), { runIds: [runId] }, makeCtx());
    release();
    await waiting;

    // wait 已经把结果交给调用方，再发一条 subagent:result 会多烧一轮模型调用。
    await vi.waitFor(() =>
      expect(runtime.readState().runs[0]?.status).toBe("done"),
    );
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("stops waiting when the host cancels the tool call", async () => {
    const { runId, release } = await startBackground("cancelled");

    const controller = new AbortController();
    const waiting = callWithSignal(
      waitTool(),
      { runIds: [runId] },
      makeCtx(),
      controller.signal,
    );
    controller.abort();

    await expect(waiting).rejects.toThrow("cancelled");
    release();
  });
});

describe("concurrency ceiling", () => {
  it("queues the fifth run instead of starting it", async () => {
    vi.mocked(createAgentSession).mockImplementation((async () => ({
      session: makeSession("never", { hang: true }),
    })) as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);
    const ctx = makeCtx();

    for (const id of ["a1", "a2", "a3", "a4", "a5"]) {
      await call(tools[0], { action: "run", agent: "explore", task: id }, ctx);
    }

    const list = await call(tools[0], { action: "list" }, ctx);
    expect(list.structuredContent.runs).toHaveLength(5);
    expect(
      list.structuredContent.runs.filter(
        (run: any) => run.status === "running",
      ),
    ).toHaveLength(4);
    expect(
      list.structuredContent.runs.filter((run: any) => run.status === "queued"),
    ).toHaveLength(1);
    await vi.waitFor(() =>
      expect(vi.mocked(createAgentSession)).toHaveBeenCalledTimes(4),
    );
  });
});

describe("session reset", () => {
  it("settles a pending foreground run instead of leaving it hanging", async () => {
    vi.mocked(createAgentSession).mockImplementation((async () => ({
      session: makeSession("never", { hang: true }),
    })) as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    const pendingRun = call(
      tools[0],
      { action: "run", task: "slow", background: false },
      makeCtx(),
    );
    await vi.waitFor(() =>
      expect(vi.mocked(createAgentSession)).toHaveBeenCalledTimes(1),
    );

    const onSessionStart = pi.on.mock.calls.find(
      ([event]) => event === "session_start",
    )?.[1];
    expect(onSessionStart).toBeTypeOf("function");
    onSessionStart?.();

    const result = await pendingRun;
    expect(result.structuredContent.status).toBe("stopped");
    expect(result.content[0].text).toContain("stopped");
  });
});

describe("stale host context", () => {
  it("settles a run even when the host context throws on read", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("ok"),
    } as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    // 会话结束后宿主 ctx 会 stale，读 ui / mode / hasUI 都抛。widget 刷新是
    // best-effort，不能让它从 launch 的 finally 里逃出去把进程打死。
    const ctx = makeCtx();
    for (const key of ["ui", "mode", "hasUI"]) {
      Object.defineProperty(ctx, key, {
        get() {
          throw new Error("This extension ctx is stale");
        },
      });
    }

    const result = await call(
      tools[0],
      { action: "run", task: "x", background: false },
      ctx,
    );

    expect(result.structuredContent.status).toBe("done");
    expect(result.content[0].text).toBe("ok");
  });
});

describe("capability inheritance", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
    loaderOptions.length = 0;
  });

  const writeAgent = (cwd: string, name: string, body: string): void => {
    const dir = join(cwd, ".pi", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), body, "utf8");
  };

  const runOnce = async (tools: any[], cwd = "/repo") => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("ok"),
    } as never);
    await call(
      tools[0],
      { action: "run", agent: "explore", task: "x", background: false },
      makeCtx({ cwd }),
    );
    return loaderOptions.at(-1);
  };
  const capabilityFactories = (options: { extensionFactories: unknown[] }) =>
    options.extensionFactories.filter((entry) => typeof entry !== "function");

  it("adds no capability extension when the parent has neither", async () => {
    const { pi, tools } = makePi();
    pi.getActiveTools.mockReturnValue(["read", "bash"]);
    pi.getAllTools.mockReturnValue([{ name: "read" }, { name: "bash" }]);
    registerSubagent(pi as never);

    const options = await runOnce(tools);

    expect(capabilityFactories(options)).toEqual([]);
  });

  it("follows the parent's codemode", async () => {
    const { pi, tools } = makePi();
    pi.getActiveTools.mockReturnValue(["read", "codemode"]);
    registerSubagent(pi as never);

    const options = await runOnce(tools);

    expect(capabilityFactories(options)).toHaveLength(1);
  });

  it("does not hand the child the parent's MCP", async () => {
    const { pi, tools } = makePi();
    pi.getAllTools.mockReturnValue([
      { name: "read" },
      { name: "mcp__toolverse__search" },
    ]);
    registerSubagent(pi as never);

    const options = await runOnce(tools);

    // 每个 child 都新建一份 MCP 客户端，dispose 不关它的 socket；默认不连。
    expect(capabilityFactories(options)).toEqual([]);
  });

  it("lets a project agent opt in with mcp: inherit", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "subagent-caps-"));
    tempDirs.push(cwd);
    writeAgent(cwd, "explore", "---\nname: explore\nmcp: inherit\n---\nbody\n");

    const { pi, tools } = makePi();
    pi.getAllTools.mockReturnValue([{ name: "mcp__toolverse__search" }]);
    registerSubagent(pi as never);

    const options = await runOnce(tools, cwd);

    // MCP + 它需要的 codemode。
    expect(capabilityFactories(options)).toHaveLength(2);
  });

  it("keeps MCP off when the parent has none", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "subagent-caps-"));
    tempDirs.push(cwd);
    writeAgent(cwd, "explore", "---\nname: explore\nmcp: inherit\n---\nbody\n");

    const { pi, tools } = makePi();
    pi.getAllTools.mockReturnValue([{ name: "read" }]);
    registerSubagent(pi as never);

    const options = await runOnce(tools, cwd);

    expect(capabilityFactories(options)).toEqual([]);
  });

  it("lets a project agent force codemode on when the parent had it off", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "subagent-caps-"));
    tempDirs.push(cwd);
    writeAgent(
      cwd,
      "explore",
      "---\nname: explore\ncodemode: true\n---\nbody\n",
    );

    const { pi, tools } = makePi();
    pi.getActiveTools.mockReturnValue(["read"]);
    pi.getAllTools.mockReturnValue([{ name: "read" }]);
    registerSubagent(pi as never);

    const options = await runOnce(tools, cwd);

    expect(capabilityFactories(options)).toHaveLength(1);
  });

  it("does not treat network permission as parent MCP availability", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "subagent-caps-"));
    tempDirs.push(cwd);
    writeAgent(cwd, "explore", "---\nname: explore\nmcp: inherit\n---\nbody\n");

    const { pi, tools } = makePi();
    pi.getActiveTools.mockReturnValue(["read", "mcp__svc__search"]);
    pi.getAllTools.mockReturnValue([{ name: "read" }]);
    registerSubagent(pi as never);

    const options = await runOnce(tools, cwd);

    expect(capabilityFactories(options)).toEqual([]);
  });

  it("reports the resolved capabilities in doctor", async () => {
    const { pi } = makePi();
    pi.getActiveTools.mockReturnValue(["codemode", "read"]);
    registerSubagent(pi as never);

    const notify = vi.fn();
    const command = subagentCommand(pi);
    await command.handler(
      "doctor",
      makeCtx({ ui: { notify, theme: testTheme } }),
    );

    const text = notify.mock.calls[0]?.[0] as string;
    expect(text).toContain("codemode=inherit mcp=none");
  });
});

describe("cancel salvage", () => {
  /** 挂起的后台 run：子会话已经读了一堆，但还没交出报告。 */
  const startHanging = async () => {
    const session = makeSession("unreachable", { hang: true });
    vi.mocked(createAgentSession).mockResolvedValue({ session } as never);
    const { pi, tools } = makePi();
    const runtime = registerSubagent(pi as never);

    const started = await call(
      tools[0],
      { action: "run", agent: "explore", task: "explore voucher" },
      makeCtx(),
    );
    await vi.waitFor(() => expect(session.subscribe).toHaveBeenCalled());
    const runId = started.structuredContent.runId as string;

    session.messages.push(
      {
        role: "assistant",
        content: [
          { type: "toolCall", name: "read", arguments: { path: "a.go" } },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "读完了 a.go，handler 还差一半" }],
      },
    );
    return { pi, runtime, tool: tools[0], runId };
  };

  it("returns the child's partial findings in the stop result", async () => {
    const { pi, tool, runId } = await startHanging();

    const result = await call(tool, { action: "stop", runId }, makeCtx());

    expect(result.content[0].text).toContain("读完了 a.go，handler 还差一半");
    expect(result.content[0].text).toContain("salvaged: 1 tool calls");
    expect(result.structuredContent).toMatchObject({
      status: "stopped",
      findings: expect.stringContaining("salvaged"),
    });
    // 父自己调 stop：正文已经在 tool result 里，不再触发新一轮。
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("delivers the salvage when the stop comes from RPC", async () => {
    const { pi, runtime, runId } = await startHanging();

    runtime.stopRun(runId);
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1));

    const [message] = pi.sendMessage.mock.calls[0];
    expect(message.content[0].text).toContain("读完了 a.go，handler 还差一半");
    expect(message.details).toMatchObject({ status: "stopped" });
  });

  it("returns the salvage from a later wait too", async () => {
    const { tool, runId } = await startHanging();

    await call(tool, { action: "stop", runId }, makeCtx());
    const waited = await call(waitTool(), { runIds: [runId] }, makeCtx());

    expect(waited.structuredContent.runs[0].text).toContain("读完了 a.go");
  });

  it("stops a run that never reached a session", async () => {
    const { pi, runtime, tool } = await startHanging();

    const result = await call(
      tool,
      { action: "stop", runId: "ghost" },
      makeCtx(),
    );

    expect(result.structuredContent.findings).toBe("");
    expect(pi.sendMessage).not.toHaveBeenCalled();
    runtime.stopRun("ghost");
  });
});

describe("steer and stop", () => {
  it("refuses to steer a run that has no live session", async () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    const result = await call(
      tools[0],
      { action: "stop", runId: "ghost" },
      makeCtx(),
    );

    expect(result.structuredContent.status).toBeNull();
  });
});

describe("doctor", () => {
  it("prints the resolved profiles and the log level", async () => {
    const { pi } = makePi();
    registerSubagent(pi as never);

    const notify = vi.fn();
    const command = subagentCommand(pi);
    await command.handler(
      "doctor",
      makeCtx({
        mode: "print",
        hasUI: false,
        ui: { notify, theme: testTheme },
      }),
    );

    const text = notify.mock.calls[0]?.[0] as string;
    expect(text).toContain("host: print (customPanels: false)");
    expect(text).toContain("reviewer [builtin]");
    expect(text).toContain("log level:");
  });
});

describe("agent file discovery", () => {
  it("reads project agents from <cwd>/.pi/agents", async () => {
    const { pi } = makePi();
    const runtime = registerSubagent(pi as never);
    const cwd = "/repo";

    const { scannedDirs } = await runtime.loadProfiles(cwd);

    expect(scannedDirs[0]).toBe("/repo/.pi/agents");
    expect(scannedDirs[1]).toMatch(/\.pi\/agent\/agents$/);
  });
});

describe("/agents command", () => {
  const commandOf = (pi: FakePi): any =>
    pi.registerCommand.mock.calls.find(([name]) => name === "agents")?.[1];

  it("registers the agents command", () => {
    const { pi } = makePi();
    registerSubagent(pi as never);

    expect(pi.registerCommand).toHaveBeenCalledWith(
      "agents",
      expect.anything(),
    );
  });

  it("falls back to a notify when the host has no custom panels", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("done") as never,
    } as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);
    await call(
      tools[0],
      { action: "run", agent: "explore", task: "x" },
      makeCtx(),
    );

    const notify = vi.fn();
    await commandOf(pi).handler("", {
      mode: "print",
      hasUI: false,
      ui: { notify, select: vi.fn(), custom: vi.fn() },
    });

    expect(notify).toHaveBeenCalled();
    expect(notify.mock.calls[0][0]).toContain("explore");
  });

  it("says so when there is nothing to show", async () => {
    const { pi } = makePi();
    registerSubagent(pi as never);

    const notify = vi.fn();
    await commandOf(pi).handler("", {
      mode: "tui",
      hasUI: true,
      ui: { notify, select: vi.fn(), custom: vi.fn() },
    });

    expect(notify.mock.calls[0][0]).toBe("no subagent runs in this session");
  });
});

describe("rpc wiring", () => {
  it("answers a list request on the reply channel", async () => {
    const { pi } = makePi();
    registerSubagent(pi as never);

    const handler = pi.events.on.mock.calls[0][1] as (raw: unknown) => void;
    handler({ version: 1, id: "req-1", method: "list" });

    const [channel, reply] = pi.events.emit.mock.calls[0];
    expect(channel).toBe("subagent:rpc:reply:req-1");
    expect(reply).toMatchObject({ version: 1, id: "req-1", ok: true });
  });

  it("replies with an error and emits nothing else for a bad envelope", async () => {
    const { pi } = makePi();
    registerSubagent(pi as never);

    const handler = pi.events.on.mock.calls[0][1] as (raw: unknown) => void;
    handler({ version: 9, id: "req-2", method: "list" });

    expect(pi.events.emit).toHaveBeenCalledTimes(1);
    expect(pi.events.emit.mock.calls[0][1]).toMatchObject({ ok: false });
  });
});

describe("rpc retry wiring", () => {
  it("retries a failed run under a fresh id and keeps the failure context", async () => {
    vi.mocked(createAgentSession).mockRejectedValue(new Error("boom"));
    const { pi, tools } = makePi();
    const runtime = registerSubagent(pi as never);

    await call(
      tools[0],
      { action: "run", agent: "explore", task: "查权限", background: false },
      makeCtx(),
    ).catch(() => undefined);
    const failed = runtime.readState().runs[0];
    expect(failed?.status).toBe("failed");

    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("retry ok"),
    } as never);
    pi.events.emit.mockClear();
    const handler = pi.events.on.mock.calls[0][1] as (raw: unknown) => void;
    handler({
      version: 1,
      id: "req-retry",
      method: "retry",
      params: { runId: failed?.runId, text: "别用缓存" },
    });

    const reply = pi.events.emit.mock.calls.find(
      ([channel]) => channel === "subagent:rpc:reply:req-retry",
    )?.[1] as { ok: boolean; result?: { runId?: string } } | undefined;
    expect(reply?.ok).toBe(true);
    const newRunId = reply?.result?.runId;
    expect(newRunId).toBeTypeOf("string");
    await vi.waitFor(() => {
      const run = runtime
        .readState()
        .runs.find((item) => item.runId === newRunId);
      expect(run?.retryOf).toBe(failed?.runId);
      expect(run?.agent).toBe("explore");
    });
    const retried = runtime
      .readState()
      .runs.find((item) => item.runId === newRunId);
    expect(retried?.task).toContain("查权限");
    expect(retried?.task).toContain("Previous attempt failed: boom");
    expect(retried?.task).toContain("别用缓存");
  });
});

describe("package wiring", () => {
  it("is listed in package.json pi.extensions", async () => {
    const raw = await readFile(
      new URL("../../package.json", import.meta.url),
      "utf8",
    );
    const pkg = JSON.parse(raw) as { pi: { extensions: string[] } };

    expect(pkg.pi.extensions).toContain("./extensions/subagent");
  });
});

describe("run ledger", () => {
  const ledgerCalls = (pi: FakePi) =>
    pi.appendEntry.mock.calls.filter(
      ([customType]) => customType === "pi-kit-subagent-run",
    );

  it("records start and settled with the result size, not the text", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("3 directories"),
    } as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    await call(
      tools[0],
      { action: "run", agent: "explore", task: "count dirs" },
      makeCtx(),
    );

    await vi.waitFor(() => expect(ledgerCalls(pi)).toHaveLength(2));
    const events = ledgerCalls(pi).map(([, data]) => data as any);

    expect(events.map((entry) => entry.event)).toEqual(["start", "settled"]);
    expect(events[1].resultChars).toBe("3 directories".length);
    expect(JSON.stringify(events)).not.toContain("3 directories");
  });

  it("records a stop", async () => {
    const session = makeSession("never", { hang: true });
    vi.mocked(createAgentSession).mockResolvedValue({ session } as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    const started = await call(
      tools[0],
      { action: "run", agent: "explore", task: "count dirs" },
      makeCtx(),
    );
    await call(
      tools[0],
      { action: "stop", runId: started.structuredContent.runId },
      makeCtx(),
    );

    const events = ledgerCalls(pi).map(([, data]) => (data as any).event);
    expect(events).toContain("stopped");
  });

  it.each(["resolve", "reject"] as const)(
    "does not append a terminal event to the ledger when prompt %ss after stop",
    async (outcome) => {
      let releasePrompt: () => void = () => undefined;
      let rejectPrompt: (error: Error) => void = () => undefined;
      const session = makeSession("late answer");
      if (outcome === "resolve") {
        session.prompt = vi.fn(async () => {
          await new Promise<void>((resolve) => {
            releasePrompt = resolve;
          });
          session.messages.push({
            role: "assistant",
            content: [{ type: "text", text: "late answer" }],
          });
        });
      } else {
        session.prompt = vi.fn(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectPrompt = reject;
            }),
        );
      }
      vi.mocked(createAgentSession).mockResolvedValue({ session } as never);
      const { pi, tools } = makePi();
      const runtime = registerSubagent(pi as never);

      const started = await call(
        tools[0],
        { action: "run", agent: "explore", task: "count dirs" },
        makeCtx(),
      );
      await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());
      await call(
        tools[0],
        { action: "stop", runId: started.structuredContent.runId },
        makeCtx(),
      );
      if (outcome === "resolve") releasePrompt();
      else rejectPrompt(new Error("aborted"));
      await vi.waitFor(() => expect(session.dispose).toHaveBeenCalled());

      const events = ledgerCalls(pi).map(([, data]) => (data as any).event);
      expect(events).toEqual(["start", "stopped"]);
      expect(runtime.readState().runs[0]?.status).toBe("stopped");
    },
  );

  it("does not prompt a child stopped while booting", async () => {
    let releaseBoot: () => void = () => undefined;
    const bootGate = new Promise<void>((resolve) => {
      releaseBoot = resolve;
    });
    const session = makeSession("late answer");
    vi.mocked(createAgentSession).mockImplementation((async () => {
      await bootGate;
      return { session };
    }) as never);
    const { pi, tools } = makePi();
    const runtime = registerSubagent(pi as never);

    const started = await call(
      tools[0],
      { action: "run", agent: "explore", task: "count dirs" },
      makeCtx(),
    );
    await vi.waitFor(() =>
      expect(vi.mocked(createAgentSession)).toHaveBeenCalledTimes(1),
    );
    await call(
      tools[0],
      { action: "stop", runId: started.structuredContent.runId },
      makeCtx(),
    );
    releaseBoot();
    await vi.waitFor(() => expect(session.dispose).toHaveBeenCalled());

    expect(session.subscribe).not.toHaveBeenCalled();
    expect(session.prompt).not.toHaveBeenCalled();
    const events = ledgerCalls(pi).map(([, data]) => (data as any).event);
    expect(events).toEqual(["start", "stopped"]);
    expect(runtime.readState().runs[0]?.status).toBe("stopped");
  });

  it("does not record a boot failure that lands after stop", async () => {
    let rejectBoot: (error: Error) => void = () => undefined;
    vi.mocked(createAgentSession).mockImplementation((async () => {
      await new Promise<void>((_resolve, reject) => {
        rejectBoot = reject;
      });
      return { session: makeSession("unused") };
    }) as never);
    const { pi, tools } = makePi();
    const runtime = registerSubagent(pi as never);

    const started = await call(
      tools[0],
      { action: "run", agent: "explore", task: "count dirs" },
      makeCtx(),
    );
    await vi.waitFor(() =>
      expect(vi.mocked(createAgentSession)).toHaveBeenCalledTimes(1),
    );
    await call(
      tools[0],
      { action: "stop", runId: started.structuredContent.runId },
      makeCtx(),
    );
    rejectBoot(new Error("boot blew up"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const events = ledgerCalls(pi).map(([, data]) => (data as any).event);
    expect(events).toEqual(["start", "stopped"]);
    expect(runtime.readState().runs[0]?.status).toBe("stopped");
  });

  it("reports unsettled runs from the previous session on session_start", () => {
    const { pi } = makePi();
    registerSubagent(pi as never);
    const notify = vi.fn();
    const onSessionStart = pi.on.mock.calls.find(
      ([event]) => event === "session_start",
    )?.[1];

    onSessionStart?.(
      {},
      makeCtx({
        ui: { notify, theme: testTheme, setWidget: vi.fn() },
        sessionManager: {
          getEntries: () => [
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: {
                runId: "run-7",
                event: "start",
                agent: "explore",
                task: "count dirs",
                at: 10,
              },
            },
          ],
        },
      }),
    );

    const text = notify.mock.calls[0]?.[0] as string;
    expect(text).toContain("run-7");
    expect(text).toContain("Nothing was resumed");
  });

  it("stays quiet when the previous session settled everything", () => {
    const { pi } = makePi();
    registerSubagent(pi as never);
    const notify = vi.fn();
    const onSessionStart = pi.on.mock.calls.find(
      ([event]) => event === "session_start",
    )?.[1];

    onSessionStart?.(
      {},
      makeCtx({
        ui: { notify, theme: testTheme, setWidget: vi.fn() },
        sessionManager: {
          getEntries: () => [
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: { runId: "run-7", event: "start", at: 10 },
            },
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: { runId: "run-7", event: "settled", at: 20 },
            },
          ],
        },
      }),
    );

    expect(notify).not.toHaveBeenCalled();
  });

  it("answers status for a run the previous session stopped at shutdown", async () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);
    const onSessionStart = pi.on.mock.calls.find(
      ([event]) => event === "session_start",
    )?.[1];

    onSessionStart?.(
      {},
      makeCtx({
        sessionManager: {
          getEntries: () => [
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: {
                runId: "deadbeef",
                event: "start",
                agent: "reviewer",
                task: "review diff",
                title: "B版落地双轴review",
                at: 10,
              },
            },
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: {
                runId: "deadbeef",
                event: "stopped",
                agent: "reviewer",
                task: "review diff",
                at: 20,
              },
            },
          ],
        },
      }),
    );

    const result = await call(
      tools[0],
      { action: "status", runId: "deadbeef" },
      makeCtx(),
    );

    expect(result.structuredContent.status).toBe("stopped");
    expect(result.content[0].text).toContain("deadbeef");
    expect(result.content[0].text).toContain("stopped");
    expect(result.content[0].text).toContain("B版落地双轴review");
  });

  it("answers status done for a run the previous session settled", async () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);
    const onSessionStart = pi.on.mock.calls.find(
      ([event]) => event === "session_start",
    )?.[1];

    onSessionStart?.(
      {},
      makeCtx({
        sessionManager: {
          getEntries: () => [
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: {
                runId: "deadbeef",
                event: "start",
                agent: "reviewer",
                task: "review diff",
                title: "B版落地双轴review",
                at: 10,
              },
            },
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: {
                runId: "deadbeef",
                event: "settled",
                agent: "reviewer",
                task: "review diff",
                at: 20,
              },
            },
          ],
        },
      }),
    );

    const result = await call(
      tools[0],
      { action: "status", runId: "deadbeef" },
      makeCtx(),
    );

    expect(result.structuredContent.status).toBe("done");
    expect(result.content[0].text).toContain("deadbeef");
    expect(result.content[0].text).toContain("done");
  });

  it("answers status failed for a run the previous session failed", async () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);
    const onSessionStart = pi.on.mock.calls.find(
      ([event]) => event === "session_start",
    )?.[1];

    onSessionStart?.(
      {},
      makeCtx({
        sessionManager: {
          getEntries: () => [
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: {
                runId: "deadbeef",
                event: "start",
                agent: "reviewer",
                task: "review diff",
                title: "B版落地双轴review",
                at: 10,
              },
            },
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: {
                runId: "deadbeef",
                event: "failed",
                agent: "reviewer",
                task: "review diff",
                at: 20,
              },
            },
          ],
        },
      }),
    );

    const result = await call(
      tools[0],
      { action: "status", runId: "deadbeef" },
      makeCtx(),
    );

    expect(result.structuredContent.status).toBe("failed");
    expect(result.content[0].text).toContain("deadbeef");
    expect(result.content[0].text).toContain("previous session");
  });

  it("settles a wait on a restored run instead of reporting it unknown", async () => {
    const { pi } = makePi();
    registerSubagent(pi as never);
    const onSessionStart = pi.on.mock.calls.find(
      ([event]) => event === "session_start",
    )?.[1];

    onSessionStart?.(
      {},
      makeCtx({
        ui: { notify: vi.fn(), theme: testTheme, setWidget: vi.fn() },
        sessionManager: {
          getEntries: () => [
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: {
                runId: "deadbeef",
                event: "start",
                agent: "reviewer",
                task: "review diff",
                at: 10,
              },
            },
          ],
        },
      }),
    );

    const result = await call(waitTool(), { runIds: ["deadbeef"] }, makeCtx());

    expect(result.structuredContent.runs[0]).toMatchObject({
      runId: "deadbeef",
      agent: "reviewer",
      status: "stopped",
    });
    expect(result.content[0].text).toContain("stopped");
  });

  it("still reports a run id that never existed as unknown after a restart", async () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);
    const onSessionStart = pi.on.mock.calls.find(
      ([event]) => event === "session_start",
    )?.[1];

    onSessionStart?.(
      {},
      makeCtx({
        sessionManager: {
          getEntries: () => [
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: {
                runId: "deadbeef",
                event: "start",
                agent: "reviewer",
                task: "review diff",
                at: 10,
              },
            },
            {
              type: "custom",
              customType: "pi-kit-subagent-run",
              data: {
                runId: "deadbeef",
                event: "settled",
                agent: "reviewer",
                task: "review diff",
                at: 20,
              },
            },
          ],
        },
      }),
    );

    await expect(
      call(tools[0], { action: "status", runId: "nope" }, makeCtx()),
    ).rejects.toThrow('unknown run "nope"');
  });
});

describe("receipt", () => {
  it("carries the observation, not the result text", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("3 directories"),
    } as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    const result = await call(
      tools[0],
      {
        action: "run",
        agent: "explore",
        task: "count dirs",
        background: false,
      },
      makeCtx(),
    );

    const receipt = (result.structuredContent as any).receipt;
    expect(receipt.version).toBe(1);
    expect(receipt.runs[0]).toMatchObject({
      agent: "explore",
      status: "done",
      taskChars: "count dirs".length,
    });
    expect(JSON.stringify(receipt)).not.toContain("3 directories");
    expect(receipt.runs[0]).not.toHaveProperty("transcript");
  });

  it("gives an empty observation when there is nothing to show", async () => {
    const { pi } = makePi();
    registerSubagent(pi as never);

    const result = await call(waitTool(), {}, makeCtx());

    expect((result.structuredContent as any).receipt).toEqual({
      version: 1,
      runs: [],
    });
  });
});

describe("state snapshots", () => {
  const snapshots = (pi: FakePi) =>
    pi.events.emit.mock.calls
      .filter(([channel]) => channel === "pi-kit:subagent:state")
      .map(([, event]) => (event as any).payload as any);

  const requestChannel = "pi-kit:subagent:state:request";
  const requestHandler = (pi: FakePi) =>
    pi.events.on.mock.calls.find(
      ([channel]) => channel === requestChannel,
    )?.[1];

  it("publishes a metadata-only snapshot when a run starts", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("3 directories"),
    } as never);
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    await call(
      tools[0],
      { action: "run", agent: "explore", task: "count dirs" },
      makeCtx(),
    );

    await vi.waitFor(() => expect(snapshots(pi).length).toBeGreaterThan(0));
    const last = snapshots(pi).at(-1);
    expect(last.kind).toBe("snapshot");
    expect(last.entries[0]).toMatchObject({
      name: "explore",
      state: "working",
      closed: false,
    });
    expect(JSON.stringify(last)).not.toContain("count dirs");
  });

  it("answers a state request with the current snapshot", async () => {
    const { pi } = makePi();
    registerSubagent(pi as never);

    const handler = requestHandler(pi);
    expect(handler).toBeTypeOf("function");
    handler({ protocol: 1, type: "state-request" });

    await vi.waitFor(() => expect(snapshots(pi).length).toBe(1));
    expect(snapshots(pi)[0]).toEqual({
      kind: "snapshot",
      empty: true,
      entries: [],
    });
  });

  it("ignores a malformed request", () => {
    const { pi } = makePi();
    registerSubagent(pi as never);

    requestHandler(pi)({ protocol: 99, type: "state-request" });
    requestHandler(pi)({ type: "state-request" });

    expect(snapshots(pi)).toEqual([]);
  });
});

describe("model-facing text stays in sync with the tool surface", () => {
  it("points at subagent_wait instead of the removed wait action", () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    const guidelines = (tools[0].promptGuidelines ?? []).join(" ");
    expect(guidelines).toContain("subagent_wait");
    expect(guidelines).not.toContain('action "wait"');
  });

  it("keeps wait-only parameters out of the lifecycle tool", () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    const parameters = JSON.stringify(tools[0].parameters);
    expect(parameters).not.toContain("runIds");
    expect(parameters).not.toContain("timeoutMs");
  });

  it("rejects a non-string action instead of silently running it", async () => {
    const { pi, tools } = makePi();
    registerSubagent(pi as never);

    await expect(
      call(tools[0], { action: 42, task: "x" }, makeCtx()),
    ).rejects.toThrow('unknown action "42"');
  });
});

describe("run metadata and nested delegation", () => {
  it("records effective tools, scope, model and thinking from the parent", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("ok"),
    } as never);
    const { pi, tools } = makePi();
    pi.getActiveTools.mockReturnValue(["read"]);
    const runtime = registerSubagent(pi as never);

    const result = await call(
      tools[0],
      { action: "run", agent: "general", task: "try write", background: false },
      makeCtx(),
    );
    expect(result.structuredContent.status).toBe("done");
    const run = runtime.readState().runs[0];
    expect(run).toBeDefined();
    expect(run?.tools).toEqual(["read"]);
    expect(run?.scope).toBe("read-only");
    expect(run?.capabilities).toEqual({
      writeFiles: false,
      execCommands: false,
      network: false,
    });
    expect(run?.model).toBe("parent-model");
    expect(run?.thinking).toBe("max");
    const options = loaderOptions.at(-1);
    expect(options.systemPrompt).toBeUndefined();
    expect(
      options.extensionFactories.filter(
        (entry: unknown) => typeof entry === "function",
      ),
    ).toEqual([]);
  });

  it("keeps nested delegation away from a read-only profile even when the parent exposes it", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("ok"),
    } as never);
    const { pi, tools } = makePi();
    pi.getActiveTools.mockReturnValue([
      "read",
      "grep",
      "find",
      "ls",
      "bash",
      "subagent",
      "subagent_wait",
    ]);
    const runtime = registerSubagent(pi as never);

    await call(
      tools[0],
      {
        action: "run",
        agent: "reviewer",
        task: "review it",
        background: false,
      },
      makeCtx(),
    );

    const run = runtime.readState().runs[0];
    expect(run?.tools).toEqual(["read", "grep", "find", "ls"]);
    expect(run?.scope).toBe("read-only");
    const options = loaderOptions.at(-1);
    expect(
      options.extensionFactories.filter(
        (entry: unknown) => typeof entry === "function",
      ),
    ).toEqual([]);
  });

  it("strips declared nested tools from a read-only profile", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "subagent-readonly-"));
    try {
      mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
      writeFileSync(
        join(cwd, ".pi", "agents", "reviewer.md"),
        "---\nname: reviewer\ntools: read, subagent, subagent_wait\npromptMode: replace\n---\nreview\n",
        "utf8",
      );
      vi.mocked(createAgentSession).mockResolvedValue({
        session: makeSession("ok"),
      } as never);
      const { pi, tools } = makePi();
      pi.getActiveTools.mockReturnValue([
        "read",
        "grep",
        "find",
        "ls",
        "bash",
        "subagent",
        "subagent_wait",
      ]);
      const runtime = registerSubagent(pi as never);

      await call(
        tools[0],
        {
          action: "run",
          agent: "reviewer",
          task: "review it",
          background: false,
        },
        makeCtx({ cwd }),
      );

      const run = runtime.readState().runs[0];
      expect(run?.tools).toEqual(["read"]);
      expect(run?.scope).toBe("read-only");
      const options = loaderOptions.at(-1);
      expect(
        options.extensionFactories.filter(
          (entry: unknown) => typeof entry === "function",
        ),
      ).toEqual([]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps nested delegation out of a write-capable run when the parent does not expose it", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("ok"),
    } as never);
    const { pi, tools } = makePi();
    const runtime = registerSubagent(pi as never);

    await call(
      tools[0],
      {
        action: "run",
        agent: "general",
        task: "try nested",
        background: false,
      },
      makeCtx(),
    );

    const run = runtime.readState().runs[0];
    expect(run?.tools).toEqual(["read", "bash"]);
    const options = loaderOptions.at(-1);
    expect(
      options.extensionFactories.filter(
        (entry: unknown) => typeof entry === "function",
      ),
    ).toEqual([]);
  });

  it("treats a write-capable profile as read-only when caller tools leave only read access", async () => {
    vi.mocked(createAgentSession).mockResolvedValue({
      session: makeSession("ok"),
    } as never);
    const { pi, tools } = makePi();
    pi.getActiveTools.mockReturnValue([
      "read",
      "grep",
      "find",
      "ls",
      "subagent",
      "subagent_wait",
    ]);
    const runtime = registerSubagent(pi as never);

    await call(
      tools[0],
      {
        action: "run",
        agent: "general",
        task: "inspect",
        background: false,
      },
      makeCtx(),
    );

    const run = runtime.readState().runs[0];
    expect(run?.tools).toEqual(["read", "grep", "find", "ls"]);
    expect(run?.scope).toBe("read-only");
    const options = loaderOptions.at(-1);
    expect(
      options.extensionFactories.filter(
        (entry: unknown) => typeof entry === "function",
      ),
    ).toEqual([]);
  });

  it("lets a child delegate a nested run tracked under the parent run", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(createAgentSession).mockImplementation((async () => {
      const session = makeSession("done");
      session.prompt = vi.fn(async () => {
        await gate;
        session.messages.push({
          role: "assistant",
          content: [{ type: "text", text: "done" }],
        });
      });
      return { session };
    }) as never);
    const { pi, tools } = makePi();
    pi.getActiveTools.mockReturnValue([
      "read",
      "bash",
      "subagent",
      "subagent_wait",
    ]);
    const runtime = registerSubagent(pi as never);

    const started = await call(
      tools[0],
      {
        action: "run",
        agent: "general",
        task: "parent task",
        background: true,
      },
      makeCtx(),
    );
    await vi.waitFor(() =>
      expect(vi.mocked(createAgentSession)).toHaveBeenCalledTimes(1),
    );
    const parentRunId = started.structuredContent.runId as string;
    expect(
      runtime.readState().runs.find((run) => run.runId === parentRunId)?.tools,
    ).toEqual(["read", "bash", "subagent", "subagent_wait"]);
    const options = loaderOptions.at(-1);
    const nestedFactory = options.extensionFactories.find(
      (entry: unknown) => typeof entry === "function",
    ) as ((childPi: any) => void) | undefined;
    expect(nestedFactory).toBeTypeOf("function");

    const childTools: any[] = [];
    const childPi = {
      registerTool: vi.fn((tool: any) => childTools.push(tool)),
      getActiveTools: vi.fn(() => [
        "read",
        "bash",
        "subagent",
        "subagent_wait",
      ]),
      getAllTools: vi.fn(() => [{ name: "read" }]),
      sendMessage: vi.fn(),
    };
    nestedFactory?.(childPi);
    const nestedTool = childTools.find((tool) => tool.name === "subagent");
    expect(nestedTool).toBeDefined();

    const nested = await nestedTool.execute(
      "nested-1",
      { action: "run", task: "nested task", background: true },
      undefined,
      undefined,
      makeCtx({
        cwd: "/child-repo",
        model: { provider: "p1", id: "child-model" },
        thinkingLevel: "low",
      }),
    );
    expect(nested.structuredContent.status).toBeNull();
    const nestedRunId = nested.structuredContent.runId as string;
    await vi.waitFor(() => {
      const run = runtime
        .readState()
        .runs.find((item) => item.runId === nestedRunId);
      expect(run?.parentRunId).toBe(parentRunId);
    });
    const nestedRun = runtime
      .readState()
      .runs.find((item) => item.runId === nestedRunId);
    expect(nestedRun?.depth).toBe(1);
    expect(nestedRun?.model).toBe("p1/child-model");
    expect(nestedRun?.thinking).toBe("low");
    await vi.waitFor(() =>
      expect(vi.mocked(createAgentSession)).toHaveBeenCalledTimes(2),
    );
    const booted = vi.mocked(createAgentSession).mock.calls[1]?.[0] as
      | {
          cwd?: string;
          model?: { provider?: string; id?: string };
          thinkingLevel?: string;
        }
      | undefined;
    expect(booted?.cwd).toBe("/child-repo");
    expect(booted?.model).toMatchObject({ provider: "p1", id: "child-model" });
    expect(booted?.thinkingLevel).toBe("low");
    release();
    await vi.waitFor(() =>
      expect(
        runtime.readState().runs.find((item) => item.runId === parentRunId)
          ?.status,
      ).toBe("done"),
    );
  });

  it("stops active nested children when the parent run settles", async () => {
    let releaseParent: () => void = () => undefined;
    const parentGate = new Promise<void>((resolve) => {
      releaseParent = resolve;
    });
    let boot = 0;
    const parentSession = makeSession("done");
    parentSession.prompt = vi.fn(async () => {
      await parentGate;
      parentSession.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "parent done" }],
      });
    });
    const childSession = makeSession("unreachable", { hang: true });
    vi.mocked(createAgentSession).mockImplementation((async () => {
      boot += 1;
      return { session: boot === 1 ? parentSession : childSession };
    }) as never);
    const { pi, tools } = makePi();
    pi.getActiveTools.mockReturnValue([
      "read",
      "bash",
      "subagent",
      "subagent_wait",
    ]);
    const runtime = registerSubagent(pi as never);
    const started = await call(
      tools[0],
      {
        action: "run",
        agent: "general",
        task: "parent task",
        background: true,
      },
      makeCtx(),
    );
    await vi.waitFor(() =>
      expect(vi.mocked(createAgentSession)).toHaveBeenCalledTimes(1),
    );
    const parentRunId = started.structuredContent.runId as string;
    await vi.waitFor(() => expect(loaderOptions.length).toBeGreaterThan(0));
    const nestedFactory = loaderOptions
      .at(-1)
      .extensionFactories.find(
        (entry: unknown) => typeof entry === "function",
      ) as ((childPi: any) => void) | undefined;
    const childTools: any[] = [];
    const childPi = {
      registerTool: vi.fn((tool: any) => childTools.push(tool)),
      getActiveTools: vi.fn(() => [
        "read",
        "bash",
        "subagent",
        "subagent_wait",
      ]),
      getAllTools: vi.fn(() => [{ name: "read" }]),
      sendMessage: vi.fn(),
    };
    nestedFactory?.(childPi);
    const nestedTool = childTools.find((tool) => tool.name === "subagent");
    const nested = await nestedTool.execute(
      "nested-1",
      { action: "run", task: "child task", background: true },
      undefined,
      undefined,
      makeCtx(),
    );
    const nestedId = nested.structuredContent.runId as string;
    await vi.waitFor(() =>
      expect(
        runtime.readState().runs.some((run) => run.runId === nestedId),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(
        runtime.readState().runs.find((run) => run.runId === nestedId)?.status,
      ).toBe("running"),
    );
    releaseParent();
    await vi.waitFor(() =>
      expect(
        runtime.readState().runs.find((run) => run.runId === parentRunId)
          ?.status,
      ).toBe("done"),
    );
    await vi.waitFor(() =>
      expect(
        runtime.readState().runs.find((run) => run.runId === nestedId)?.status,
      ).toBe("stopped"),
    );
  });

  it("delivers a retried nested run back to the spawning child session", async () => {
    let releaseParent: () => void = () => undefined;
    const parentGate = new Promise<void>((resolve) => {
      releaseParent = resolve;
    });
    const parentSession = makeSession("done");
    parentSession.prompt = vi.fn(async () => {
      await parentGate;
      parentSession.messages.push({
        role: "assistant",
        content: [{ type: "text", text: "parent done" }],
      });
    });
    let boot = 0;
    vi.mocked(createAgentSession).mockImplementation((async () => {
      boot += 1;
      if (boot === 1) return { session: parentSession };
      if (boot === 2) throw new Error("nested boom");
      return { session: makeSession("nested retry ok") };
    }) as never);
    const { pi, tools } = makePi();
    pi.getActiveTools.mockReturnValue([
      "read",
      "bash",
      "subagent",
      "subagent_wait",
    ]);
    const runtime = registerSubagent(pi as never);
    const started = await call(
      tools[0],
      {
        action: "run",
        agent: "general",
        task: "parent task",
        background: true,
      },
      makeCtx(),
    );
    const parentId = started.structuredContent.runId as string;
    await vi.waitFor(() =>
      expect(vi.mocked(createAgentSession)).toHaveBeenCalledTimes(1),
    );
    const nestedFactory = loaderOptions
      .at(-1)
      .extensionFactories.find(
        (entry: unknown) => typeof entry === "function",
      ) as ((childPi: any) => void) | undefined;
    const childTools: any[] = [];
    const childPi = {
      registerTool: vi.fn((tool: any) => childTools.push(tool)),
      getActiveTools: vi.fn(() => [
        "read",
        "bash",
        "subagent",
        "subagent_wait",
      ]),
      getAllTools: vi.fn(() => [{ name: "read" }]),
      sendMessage: vi.fn(),
    };
    nestedFactory?.(childPi);
    const nestedTool = childTools.find((tool) => tool.name === "subagent");
    const nested = await nestedTool.execute(
      "nested-1",
      { action: "run", task: "nested first", background: true },
      undefined,
      undefined,
      makeCtx(),
    );
    const nestedId = nested.structuredContent.runId as string;
    await vi.waitFor(() =>
      expect(
        runtime.readState().runs.find((run) => run.runId === nestedId)?.status,
      ).toBe("failed"),
    );
    childPi.sendMessage.mockClear();
    pi.events.emit.mockClear();
    const handler = pi.events.on.mock.calls[0][1] as (raw: unknown) => void;
    handler({
      version: 1,
      id: "retry-nested",
      method: "retry",
      params: { runId: nestedId },
    });
    const reply = pi.events.emit.mock.calls.find(
      ([channel]) => channel === "subagent:rpc:reply:retry-nested",
    )?.[1] as { ok: boolean; result?: { runId?: string } } | undefined;
    expect(reply?.ok).toBe(true);
    const retryId = reply?.result?.runId;
    expect(retryId).toBeTypeOf("string");
    await vi.waitFor(() =>
      expect(
        runtime.readState().runs.find((run) => run.runId === retryId)?.status,
      ).toBe("done"),
    );
    await vi.waitFor(() => expect(childPi.sendMessage).toHaveBeenCalled());
    expect(
      childPi.sendMessage.mock.calls.some(([message]) =>
        JSON.stringify(message).includes("nested retry ok"),
      ),
    ).toBe(true);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    releaseParent();
    await vi.waitFor(() =>
      expect(
        runtime.readState().runs.find((run) => run.runId === parentId)?.status,
      ).toBe("done"),
    );
  });
});
