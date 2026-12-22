import { describe, expect, it } from "vitest";
import { MODE_WIDGET_KEY, STATUS_KEY, TODO_WIDGET_KEY } from "./constants.js";
import {
  claimsStatusSurface,
  decidePlanModeUi,
  type PlanModeHostCapabilities,
  type PlanModeUiContent,
  type PlanModeUiInput,
} from "./widget-plan.js";

/**
 * `decidePlanModeUi` 的值表（Functional Core：value in / value out）。
 *
 * 三组契约：表达方式由**宿主能力**决定，不由宿主身份决定；自动展开
 * 只在挂载那一刻生效，所以首次出现要发两帧；内容可见的宿主调用序列不变。
 */

const AUTO_EXPAND_RANGE = { min: 2, max: 3 };
const HOST_WITH_AUTO_EXPAND: PlanModeHostCapabilities = {
  contentVisibleWithoutInteraction: false,
  autoExpandedLines: AUTO_EXPAND_RANGE,
  lineLimit: null,
  factory: true,
};
const TUI_HOST: PlanModeHostCapabilities = {
  contentVisibleWithoutInteraction: true,
  autoExpandedLines: null,
  lineLimit: 10,
  factory: true,
};

const modeLines = ["Plan Mode: Act · Act · Alt+0 toggles"];
const statusText = "Plan Mode: Act · #1/4 实现状态机 · 0/4 已完成";

type InputOverrides = {
  host?: Partial<PlanModeHostCapabilities>;
  todoWidgetPresent?: boolean;
  content?: Partial<PlanModeUiContent>;
};

const input = (
  host: PlanModeHostCapabilities,
  over: InputOverrides = {},
): PlanModeUiInput => ({
  host: { ...host, ...over.host },
  todoWidgetPresent: over.todoWidgetPresent ?? false,
  content: {
    todoLines: [],
    modeLines,
    statusText: host.contentVisibleWithoutInteraction ? undefined : statusText,
    ...over.content,
  },
});

const collapsedInput = (over: InputOverrides = {}) =>
  input(HOST_WITH_AUTO_EXPAND, over);
const tuiInput = (over: InputOverrides = {}) => input(TUI_HOST, over);

const todoLines = (count: number): string[] =>
  Array.from(
    { length: count },
    (_, index) => `  #${index + 1} [ ] 任务${index + 1}`,
  );

describe("decidePlanModeUi: 表达方式由宿主能力决定", () => {
  it("内容要点开才可见：模式文案走状态行，不发 mode widget", () => {
    const decision = decidePlanModeUi(collapsedInput());

    expect(decision.emissions).toEqual([
      { kind: "status", key: STATUS_KEY, text: statusText },
      { kind: "widget-clear", key: TODO_WIDGET_KEY },
    ]);
  });

  it("内容一直可见：模式文案留在 mode widget，status 恒为清空", () => {
    const decision = decidePlanModeUi(tuiInput());

    expect(decision.emissions).toEqual([
      { kind: "status", key: STATUS_KEY, text: undefined },
      {
        kind: "widget",
        key: MODE_WIDGET_KEY,
        lines: modeLines,
        transport: "lines",
        placement: "aboveEditor",
      },
      { kind: "widget-clear", key: TODO_WIDGET_KEY },
    ]);
  });

  it("判据是能力而不是宿主身份：同样“内容不可见”的未知宿主也走状态行", () => {
    const unknownHost = input(
      { ...HOST_WITH_AUTO_EXPAND, autoExpandedLines: null },
      { content: { todoLines: todoLines(6), statusText } },
    );
    const decision = decidePlanModeUi(unknownHost);

    expect(
      decision.emissions.filter((emission) => emission.kind === "widget"),
    ).toEqual([
      // 没有自动展开能力 ⇒ 不 seed，只发完整列表一次（placement 由 Core 给出）。
      {
        kind: "widget",
        key: TODO_WIDGET_KEY,
        lines: todoLines(6),
        transport: "lines",
        placement: "belowEditor",
      },
    ]);
    expect(decision.emissions[0]).toEqual({
      kind: "status",
      key: STATUS_KEY,
      text: statusText,
    });
  });
});

describe("decidePlanModeUi: 内容不可见 + 2..3 行自动展开", () => {
  it("没有 todo 时只发状态、清掉 TODO widget", () => {
    expect(decidePlanModeUi(collapsedInput())).toEqual({
      emissions: [
        { kind: "status", key: STATUS_KEY, text: statusText },
        { kind: "widget-clear", key: TODO_WIDGET_KEY },
      ],
      todoWidgetPresent: false,
    });
  });

  it("首次出现、列表本来就在 2..3 行内时只发一帧", () => {
    const full = ["heading", "progress", ...todoLines(1)];
    const decision = decidePlanModeUi(
      collapsedInput({ content: { todoLines: full } }),
    );

    expect(decision.emissions).toEqual([
      { kind: "status", key: STATUS_KEY, text: statusText },
      {
        kind: "widget",
        key: TODO_WIDGET_KEY,
        lines: full,
        transport: "lines",
        placement: "belowEditor",
      },
    ]);
    expect(decision.todoWidgetPresent).toBe(true);
  });

  it("首次出现、长列表先发 3 行再发完整列表（命中挂载时的默认展开）", () => {
    const full = todoLines(6);
    const decision = decidePlanModeUi(
      collapsedInput({ content: { todoLines: full } }),
    );

    expect(decision.emissions).toEqual([
      { kind: "status", key: STATUS_KEY, text: statusText },
      {
        kind: "widget",
        key: TODO_WIDGET_KEY,
        lines: full.slice(0, 3),
        transport: "lines",
        placement: "belowEditor",
      },
      {
        kind: "widget",
        key: TODO_WIDGET_KEY,
        lines: full,
        transport: "lines",
        placement: "belowEditor",
      },
    ]);
    expect(decision.todoWidgetPresent).toBe(true);
  });

  it("已经出现过之后只发完整列表（不再 seed）", () => {
    const full = todoLines(6);
    const decision = decidePlanModeUi(
      collapsedInput({ content: { todoLines: full }, todoWidgetPresent: true }),
    );

    expect(decision.emissions).toEqual([
      { kind: "status", key: STATUS_KEY, text: statusText },
      {
        kind: "widget",
        key: TODO_WIDGET_KEY,
        lines: full,
        transport: "lines",
        placement: "belowEditor",
      },
    ]);
  });

  it("清空后再出现会重新 seed（面板再次默认展开）", () => {
    const cleared = decidePlanModeUi(collapsedInput());
    expect(cleared.todoWidgetPresent).toBe(false);

    const full = todoLines(6);
    const again = decidePlanModeUi(
      collapsedInput({
        content: { todoLines: full },
        todoWidgetPresent: cleared.todoWidgetPresent,
      }),
    );
    expect(
      again.emissions.filter((emission) => emission.kind === "widget"),
    ).toEqual([
      {
        kind: "widget",
        key: TODO_WIDGET_KEY,
        lines: full.slice(0, 3),
        transport: "lines",
        placement: "belowEditor",
      },
      {
        kind: "widget",
        key: TODO_WIDGET_KEY,
        lines: full,
        transport: "lines",
        placement: "belowEditor",
      },
    ]);
  });

  it("列表短于宿主的展开下限时不制造重复两帧", () => {
    const decision = decidePlanModeUi(
      collapsedInput({ content: { todoLines: ["只有一行"] } }),
    );
    expect(
      decision.emissions.filter((emission) => emission.kind === "widget"),
    ).toEqual([
      {
        kind: "widget",
        key: TODO_WIDGET_KEY,
        lines: ["只有一行"],
        transport: "lines",
        placement: "belowEditor",
      },
    ]);
  });

  it("宿主没有自动展开区间时绝不 seed", () => {
    const full = todoLines(6);
    const decision = decidePlanModeUi(
      collapsedInput({
        host: { autoExpandedLines: null },
        content: { todoLines: full },
      }),
    );
    expect(
      decision.emissions.filter((emission) => emission.kind === "widget"),
    ).toEqual([
      {
        kind: "widget",
        key: TODO_WIDGET_KEY,
        lines: full,
        transport: "lines",
        placement: "belowEditor",
      },
    ]);
  });
});

describe("decidePlanModeUi: 内容可见的宿主（与改造前的调用序列一致）", () => {
  it("无 todo：status → mode widget → 清掉 TODO widget", () => {
    expect(decidePlanModeUi(tuiInput())).toEqual({
      emissions: [
        { kind: "status", key: STATUS_KEY, text: undefined },
        {
          kind: "widget",
          key: MODE_WIDGET_KEY,
          lines: modeLines,
          transport: "lines",
          placement: "aboveEditor",
        },
        { kind: "widget-clear", key: TODO_WIDGET_KEY },
      ],
      todoWidgetPresent: false,
    });
  });

  it("有 todo：status → mode widget → 完整列表（一次，不 seed、不发 status）", () => {
    const full = todoLines(6);
    expect(
      decidePlanModeUi(tuiInput({ content: { todoLines: full } })),
    ).toEqual({
      emissions: [
        { kind: "status", key: STATUS_KEY, text: undefined },
        {
          kind: "widget",
          key: MODE_WIDGET_KEY,
          lines: modeLines,
          transport: "lines",
          placement: "aboveEditor",
        },
        {
          kind: "widget",
          key: TODO_WIDGET_KEY,
          lines: full,
          transport: "lines",
          placement: "belowEditor",
        },
      ],
      todoWidgetPresent: true,
    });
  });

  it("给了 statusText 也不会在内容可见的宿主发出去", () => {
    const decision = decidePlanModeUi(
      tuiInput({
        content: { statusText, todoLines: todoLines(2) },
      }),
    );
    expect(decision.emissions[0]).toEqual({
      kind: "status",
      key: STATUS_KEY,
      text: undefined,
    });
  });
});

describe("decidePlanModeUi: TODO widget 的传输通道", () => {
  const todoEmissions = (decision: ReturnType<typeof decidePlanModeUi>) =>
    decision.emissions.filter(
      (emission) =>
        emission.kind === "widget" && emission.key === TODO_WIDGET_KEY,
    );

  it("行数在宿主上限内：仍然发数组（行为不变）", () => {
    const decision = decidePlanModeUi(
      tuiInput({ content: { todoLines: todoLines(8) } }),
    );

    expect(todoEmissions(decision)).toEqual([
      expect.objectContaining({
        key: TODO_WIDGET_KEY,
        transport: "lines",
      }),
    ]);
  });

  it("行数超过宿主上限：改走组件工厂，不交给宿主截断", () => {
    const full = todoLines(12);
    const decision = decidePlanModeUi(
      tuiInput({ content: { todoLines: full } }),
    );

    expect(todoEmissions(decision)).toEqual([
      {
        kind: "widget",
        key: TODO_WIDGET_KEY,
        lines: full,
        transport: "component",
        placement: "belowEditor",
      },
    ]);
  });

  it("宿主没有组件工厂时不换路：宁可让宿主补截断标记，也不自己丢行", () => {
    const full = todoLines(12);
    const decision = decidePlanModeUi(
      tuiInput({
        host: { factory: false },
        content: { todoLines: full },
      }),
    );

    expect(todoEmissions(decision)).toEqual([
      {
        kind: "widget",
        key: TODO_WIDGET_KEY,
        lines: full,
        transport: "lines",
        placement: "belowEditor",
      },
    ]);
  });

  it("宿主没有条数上限时不换路", () => {
    const full = todoLines(12);
    const decision = decidePlanModeUi(
      collapsedInput({ content: { todoLines: full } }),
    );

    expect(
      todoEmissions(decision).every(
        (emission) =>
          emission.kind === "widget" && emission.transport === "lines",
      ),
    ).toBe(true);
  });

  it("seed 帧按自己的行数选通道，完整列表按自己的行数选", () => {
    const full = todoLines(6);
    const decision = decidePlanModeUi(
      collapsedInput({
        host: { lineLimit: 2 },
        content: { todoLines: full },
      }),
    );

    expect(todoEmissions(decision)).toEqual([
      expect.objectContaining({
        lines: full.slice(0, 3),
        transport: "component",
      }),
      expect.objectContaining({ lines: full, transport: "component" }),
    ]);
  });
});

describe("claimsStatusSurface: 谁渲染那块可见面", () => {
  it("内容一直可见的宿主：有 mode widget 就是接管", () => {
    expect(claimsStatusSurface(tuiInput())).toBe(true);
  });

  it("mode widget 没有行时不接管", () => {
    expect(claimsStatusSurface(tuiInput({ content: { modeLines: [] } }))).toBe(
      false,
    );
  });

  it("内容要点开才可见的宿主：有状态文本才接管", () => {
    expect(claimsStatusSurface(collapsedInput())).toBe(true);
  });

  it("内容不可见宿主纯 act 会话没有状态行，不接管", () => {
    expect(
      claimsStatusSurface(
        collapsedInput({ content: { statusText: undefined } }),
      ),
    ).toBe(false);
  });
});
