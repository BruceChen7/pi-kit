#!/usr/bin/env node
/**
 * codemode 契约探针：证明 pi 1.9/1.10 的 codemode 仍然能调用 pi-kit 的工具，
 * 并把 `outputSchema` 解析成结构化值。
 *
 * 为什么需要它：`npm test` 只覆盖进程内逻辑，`verify-plugin.mjs` 只证明工具注册。
 * codemode 的实际契约（脚本里 `tools.x()` 解析成什么、`api()` / `ALL_TOOLS` 能不能
 * 找到我们的工具）只有真跑一次脚本才知道，而这一层在 pi 1.9.0（描述缩短、
 * `inlineBudget` 默认 0、`api()` 上线）和 1.10.0（`reachesTools` 不再返回晚期注册
 * 的工具）改过。
 *
 * 不调用模型：脚本通过 `codemode.execute()` 直接驱动，嵌套工具调用走
 * `_executeNestedToolCall`。这两步都是 pi 的内部 API，升级后脚本报错时先怀疑这里，
 * 见 features/codemode.md 的 Gotchas。
 *
 *   node scripts/verify-codemode.mjs
 *   node scripts/verify-codemode.mjs --plugin extensions/poteto-route \
 *     --tool route_task --args '{"route":"research","mode":"pause","task":"probe"}'
 *
 * 退出码：0 通过，1 失败，2 参数错误。
 */

import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const DEFAULT_PLUGIN = "extensions/poteto-route";
const DEFAULT_TOOL = "route_task";
const DEFAULT_ARGS = JSON.stringify({
  route: "research",
  mode: "pause",
  task: "codemode probe",
});
const VALUE_TOOL = "probe_value";
const TEXT_TOOL = "probe_text";

/** 探针扩展：一个带 outputSchema 的工具，一个只有文本的工具。 */
const PROBE_EXTENSION = `
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function codemodeProbe(pi: ExtensionAPI) {
  pi.registerTool({
    name: "${VALUE_TOOL}",
    label: "probe value",
    description: "Return a structured value.",
    parameters: Type.Object({ value: Type.Number() }),
    outputSchema: Type.Object({ value: Type.Number(), doubled: Type.Number() }),
    async execute(_id: string, params: { value: number }) {
      const payload = { value: params.value, doubled: params.value * 2 };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        details: payload,
        structuredContent: payload,
      };
    },
  });

  pi.registerTool({
    name: "${TEXT_TOOL}",
    label: "probe text",
    description: "Return text only, no outputSchema.",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text" as const, text: "plain text result" }],
        details: {},
      };
    },
  });
}
`;

const FLAGS = new Set(["--plugin", "--tool", "--args", "--out"]);

/** 纯：解析 argv。 */
export function parseArgs(argv) {
  const options = {
    plugin: DEFAULT_PLUGIN,
    tool: DEFAULT_TOOL,
    args: DEFAULT_ARGS,
    out: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!FLAGS.has(flag)) {
      return { ok: false, error: `unknown argument "${flag}"` };
    }
    const value = argv[index + 1];
    if (value === undefined) {
      return { ok: false, error: `missing value for ${flag}` };
    }
    index += 1;
    const key = flag.slice(2);
    if (key === "args") {
      try {
        options.args = JSON.stringify(JSON.parse(value));
      } catch (error) {
        return { ok: false, error: `--args is not JSON: ${error.message}` };
      }
      continue;
    }
    options[key] = value;
  }

  return { ok: true, options };
}

/** codemode 的脚本输出是「Script completed\n…\nOutput:\n<json>」，取最后一段 JSON。 */
function scriptOutput(text) {
  const marker = text.lastIndexOf("Output:");
  const body =
    marker === -1 ? "" : text.slice(marker + "Output:".length).trim();
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    return { ok: false, body };
  }
}

function check(checks, name, ok, detail) {
  checks.push({
    name,
    ok: Boolean(ok),
    ...(detail === undefined ? {} : { detail }),
  });
}

/**
 * 纯：把运行时事实折成判定。facts 由 shell 采集，这里只做 value in / value out，
 * 便于以后把断言单独拿出来测。
 */
export function evaluate(facts) {
  const checks = [];
  const value = facts.scripts["value tool"]?.output?.value;
  const text = facts.scripts["text tool"]?.output?.value;
  const plugin = facts.scripts["plugin tool"]?.output?.value;
  const api = facts.scripts["api lookup"]?.output?.value;
  const allTools = facts.scripts["all tools"]?.output?.value;
  const unknown = facts.scripts["unknown tool"]?.output?.value?.message;

  check(checks, "codemode registered", facts.codemode.registered);
  check(
    checks,
    "codemode description is short",
    facts.codemode.descriptionChars > 0 &&
      facts.codemode.descriptionChars < 2000,
    `${facts.codemode.descriptionChars} chars`,
  );
  check(
    checks,
    "codemode is model-only",
    facts.codemode.exposure === "model-only",
    facts.codemode.exposure,
  );
  check(
    checks,
    "codemode is not callable from other tools",
    !facts.callableTools.includes("codemode"),
  );
  check(
    checks,
    "value tool resolves to an object",
    value?.type === "object" && value?.r?.doubled === 42,
    JSON.stringify(value),
  );
  check(
    checks,
    "text tool resolves to a string",
    text?.type === "string" && text?.r === "plain text result",
    JSON.stringify(text),
  );
  check(
    checks,
    "plugin tool runs from a script",
    plugin?.ok === true,
    `${plugin?.type}: ${plugin?.head?.slice(0, 60) ?? ""}`,
  );
  check(
    checks,
    "api() names the plugin tool",
    typeof api?.signature === "string" &&
      api.signature.includes(`tools.${facts.plugin.tool}(`),
    api?.signature?.slice(0, 80),
  );
  check(
    checks,
    "ALL_TOOLS lists the plugin tool",
    Array.isArray(allTools) && allTools.includes(facts.plugin.tool),
    JSON.stringify(allTools),
  );
  check(
    checks,
    "unknown tool lists what is available",
    typeof unknown === "string" &&
      unknown.includes("does not exist") &&
      unknown.includes(facts.plugin.tool),
    unknown?.slice(0, 80),
  );

  return { ok: checks.every((entry) => entry.ok), checks };
}

/** pi 的版本只用于记录；package.json 不在 exports 里，按路径读文件。 */
function piVersion() {
  try {
    const packagePath = path.join(
      REPO_ROOT,
      "node_modules/@earendil-works/pi-coding-agent/package.json",
    );
    return JSON.parse(readFileSync(packagePath, "utf8")).version;
  } catch {
    return "unknown";
  }
}

async function run(options) {
  let sdk;
  try {
    sdk = await import("@earendil-works/pi-coding-agent");
  } catch {
    throw new Error(
      "cannot import @earendil-works/pi-coding-agent; run npm install first",
    );
  }

  const pluginDir = path.resolve(REPO_ROOT, options.plugin);
  const runDir = path.resolve(
    options.out ??
      path.join(
        REPO_ROOT,
        ".pi/verify-runs",
        `${new Date().toISOString().replace(/[:.]/g, "-")}-codemode`,
      ),
  );
  await mkdir(runDir, { recursive: true });

  const probePath = path.join(runDir, "probe-ext.ts");
  await writeFile(probePath, PROBE_EXTENSION, "utf8");

  const loader = new sdk.DefaultResourceLoader({
    cwd: REPO_ROOT,
    agentDir: sdk.getAgentDir(),
    noExtensions: true,
    additionalExtensionPaths: [probePath, pluginDir],
    extensionFactories: [sdk.createCodemodeExtension()],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();

  const loadErrors = (loader.getExtensions().errors ?? []).map(
    (error) => error?.message ?? String(error),
  );

  const { session } = await sdk.createAgentSession({
    resourceLoader: loader,
    sessionManager: sdk.SessionManager.inMemory(REPO_ROOT),
    tools: ["codemode", VALUE_TOOL, TEXT_TOOL, options.tool],
  });

  // 扩展在 session_start 里注册的工具（qmd-search 这种）需要 bind 之后才存在。
  await session.bindExtensions({});

  const codemode = session.getToolDefinition("codemode");
  const facts = {
    piVersion: piVersion(),
    plugin: { dir: options.plugin, tool: options.tool, args: options.args },
    loadErrors,
    activeTools: session.getActiveToolNames().sort(),
    callableTools: session.getCallableToolNames().sort(),
    codemode: {
      registered: Boolean(codemode),
      descriptionChars: codemode?.description?.length ?? 0,
      exposure: codemode?.exposure,
      defaultActive: codemode?.defaultActive,
      reachesToolsType: typeof codemode?.reachesTools,
    },
    scripts: {},
  };

  // codemode 的嵌套调用要求一条 assistant 消息作为 parent tool call 的出处。
  session.state.messages.push({
    role: "assistant",
    content: [
      { type: "toolCall", id: "probe-parent", name: "codemode", arguments: {} },
    ],
    api: "probe",
    provider: "probe",
    model: "probe",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  });

  const scripts = {
    "value tool": `const r = await tools.${VALUE_TOOL}({ value: 21 }); return { type: typeof r, r };`,
    "text tool": `const r = await tools.${TEXT_TOOL}({}); return { type: typeof r, r };`,
    "plugin tool": `const r = await tools.${options.tool}(${options.args}); return { type: typeof r, ok: r !== undefined && r !== null, head: String(typeof r === "object" ? JSON.stringify(r) : r).slice(0, 120) };`,
    "api lookup": `const s = await api(${JSON.stringify(options.tool)}); return { signature: String(s) };`,
    "all tools": "return ALL_TOOLS.map((tool) => tool.name);",
    "unknown tool": `try { await tools.pi_kit_no_such_tool({}); return { message: "" }; } catch (error) { return { message: error.message }; }`,
  };

  try {
    let index = 0;
    for (const [name, code] of Object.entries(scripts)) {
      index += 1;
      const callId = `probe-parent/${index}`;
      const record = { ms: 0, text: "", output: undefined };
      const started = Date.now();
      try {
        const ctx = session._extensionRunner.createToolContext(
          callId,
          undefined,
        );
        const result = await codemode.execute(
          callId,
          { code },
          undefined,
          undefined,
          ctx,
        );
        record.text = (result?.content ?? [])
          .map((part) => (part?.type === "text" ? part.text : ""))
          .join("");
        record.isError = result?.isError;
        record.output = scriptOutput(record.text);
      } catch (error) {
        record.threw = error?.message ?? String(error);
      }
      record.ms = Date.now() - started;
      facts.scripts[name] = record;
    }
  } finally {
    session.dispose();
  }

  const verdict = evaluate(facts);
  const summary = {
    verdict: verdict.ok ? "PASS" : "FAIL",
    checks: verdict.checks,
    facts,
  };
  await writeFile(
    path.join(runDir, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    "utf8",
  );

  return { verdict, summary, runDir };
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    process.exit(2);
  }

  try {
    const { verdict, summary, runDir } = await run(parsed.options);
    for (const entry of verdict.checks) {
      const status = entry.ok ? "PASS" : "FAIL";
      const detail = entry.detail === undefined ? "" : ` (${entry.detail})`;
      console.log(`${status} ${entry.name}${detail}`);
    }
    console.log(`${verdict.ok ? "PASS" : "FAIL"} codemode contract`);
    console.log(`evidence: ${path.relative(REPO_ROOT, runDir)}`);
    if (summary.facts.loadErrors.length > 0) {
      console.log(
        `extension load errors: ${summary.facts.loadErrors.join("; ")}`,
      );
    }
    process.exit(verdict.ok ? 0 : 1);
  } catch (error) {
    console.error(`FAIL ${error?.message ?? error}`);
    process.exit(1);
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  await main();
}
