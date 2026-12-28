import type {
  ExtensionAPI,
  ExtensionCommandContext,
  KeybindingHints,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { findDeepSeekApiKey } from "../shared/deepseek-api.ts";
import { stringEnum } from "../shared/string-enum.ts";
import {
  MAX_ALLOWED_SOURCES,
  MAX_QUERY_BUDGET,
  MAX_TIMEOUT_MS,
  MIN_QUERY_BUDGET,
  MIN_TIMEOUT_MS,
  SETTINGS_COMMAND,
  TOOL_NAME,
} from "./constants.js";
import {
  asModel,
  DEFAULT_WEB_SEARCH_SETTINGS,
  formatCodexModel,
  formatSettings,
  loadSettings,
  saveSettings,
} from "./settings.js";
import type {
  CodexFailureDetails,
  CodexWebSearchDetails,
  DefuddleMode,
  RetryProvenance,
  SearchFreshness,
  SearchMode,
  WebSearchProgressDetails,
  WebSearchProvider,
  WebSearchSettings,
  WebSearchTurnState,
} from "./types.js";
import type { ExecuteWebSearchOptions } from "./web-search.js";

const SETTINGS_ARGUMENT_OPTIONS = [
  "status",
  "reset",
  "provider auto",
  "provider opencli",
  "provider deepseek",
  "provider codex",
  "default-mode fast",
  "default-mode deep",
  "fast-freshness cached",
  "fast-freshness live",
  "deep-freshness cached",
  "deep-freshness live",
  "fast-max-sources 5",
  "deep-max-sources 5",
  "default-max-sources 5",
  "codex-model inherit",
  "defuddle-mode off",
  "defuddle-mode direct",
  "defuddle-mode fallback",
  "defuddle-mode both",
  "fast-timeout-ms 90000",
  "deep-timeout-ms 240000",
  "defuddle-timeout-ms 45000",
  "fast-query-budget 10",
  "deep-query-budget 24",
] as const;

export default function webSearchExtension(pi: ExtensionAPI) {
  const turnState: WebSearchTurnState = { fastModeExhausted: false };
  const resetTurnState = (): void => {
    turnState.fastModeExhausted = false;
  };

  pi.on("turn_start", resetTurnState);
  pi.on("turn_end", resetTurnState);
  pi.on("agent_end", resetTurnState);

  pi.registerTool({
    name: TOOL_NAME,
    label: "Web Search",
    description:
      "Search the public web and return a concise summary with sources. The default auto provider searches via the local OpenCLI browser bridge (Google, DuckDuckGo, Brave fallback), extracts page content with Defuddle or opencli web read, and summarizes with DeepSeek; URL-only queries use direct Defuddle/opencli extraction, and OpenCLI failures fall back to built-in DeepSeek server-side search. Set provider=codex to use the legacy Codex CLI path. Use fast mode for quick factual lookups and deep mode only when the user explicitly wants broader research. Freshness can be cached or live, with live preferred for clearly time-sensitive requests. Timeouts, provider behavior, and per-mode defaults are configurable via /web-search-settings. Output is truncated to Pi's standard limits when needed.",
    parameters: Type.Object({
      query: Type.String({ description: "What to search for on the web" }),
      maxSources: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 10,
          description:
            "Maximum number of sources to include in the result. If omitted, the saved fast/deep default is used.",
        }),
      ),
      mode: Type.Optional(
        stringEnum(["fast", "deep"] as const, {
          description:
            "Search depth. Use fast for simple lookups. Use deep only when the user explicitly asks for broader research.",
        }),
      ),
      freshness: Type.Optional(
        stringEnum(["cached", "live"] as const, {
          description:
            "Freshness override. Use live for time-sensitive questions like today, latest, score, result, or weather.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const options: ExecuteWebSearchOptions = {
        cwd: ctx.cwd,
        settings: await loadSettings(),
        turnState,
        resolveDeepSeekApiKey: async () => {
          const found = await findDeepSeekApiKey({
            getApiKeyForProvider: (provider) =>
              ctx.modelRegistry.getApiKeyForProvider(provider),
            env: process.env,
          });
          return found?.apiKey;
        },
      };

      if (signal) options.signal = signal;
      if (onUpdate) options.onUpdate = onUpdate;

      const { executeWebSearch } = await import("./web-search.js");
      return executeWebSearch(params, options);
    },
    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("web_search "));
      text += theme.fg("accent", formatInlineQuery(args.query));
      text += theme.fg(
        "dim",
        ` [${args.mode ?? "default"}/${args.freshness ?? "auto"}]`,
      );
      if (args.maxSources) {
        text += theme.fg("dim", ` (${args.maxSources} sources max)`);
      }
      return new Text(text, 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) {
        const details = result.details as WebSearchProgressDetails | undefined;
        return new Text(
          renderProgress(details, expanded, theme, context),
          0,
          0,
        );
      }

      const details = result.details as
        | Partial<CodexWebSearchDetails>
        | undefined;
      if (!hasRenderableResultDetails(details)) {
        const content = result.content.find((part) => part.type === "text");
        const text = content?.type === "text" ? content.text : "";
        const failed = looksLikeFailureText(text);
        const statusLine = failed
          ? theme.fg("warning", "⚠ Web search failed")
          : theme.fg("success", "✓ Web search finished");

        if (text && expanded) {
          return new Text(
            `${statusLine}\n\n${formatToolOutput(text, theme)}`,
            0,
            0,
          );
        }
        return new Text(statusLine, 0, 0);
      }

      const pageActions = Array.isArray(details.pageActions)
        ? details.pageActions
        : [];
      const failure = details.failure;
      let text = theme.fg(
        failure ? "warning" : "success",
        failure
          ? `⚠ ${formatFailureLabel(failure)}`
          : `✓ ${details.sourceCount} source${details.sourceCount === 1 ? "" : "s"}`,
      );
      text += theme.fg(
        "muted",
        ` from ${details.searchCount} search${details.searchCount === 1 ? "" : "es"} [${details.mode}/${details.freshness}]`,
      );

      if (details.truncated) {
        text += theme.fg("warning", " (truncated)");
      }

      if (details.retry) {
        text += theme.fg("warning", " (auto-escalated)");
      }

      if (details.modelFallback) {
        text += theme.fg("warning", " (model fallback)");
      }

      if (details.defuddle) {
        text += theme.fg("warning", " (defuddle)");
      }

      if (details.opencli) {
        text += theme.fg("success", ` (opencli ${details.opencli.adapter})`);
      }

      if (details.deepseekFallback) {
        text += theme.fg(
          details.deepseekFallback.error ? "warning" : "success",
          details.deepseekFallback.error
            ? " (fallback failed)"
            : ` (${details.deepseekFallback.provider} fallback)`,
        );
      }

      if (!expanded) {
        text += theme.fg(
          "dim",
          ` (${context.keyHint("app.tools.expand", "to expand")})`,
        );
        const latestDetail = formatCollapsedResultDetail(details, pageActions);
        if (latestDetail) {
          text += `\n${theme.fg("dim", latestDetail)}`;
        }
        if (details.defuddle?.urls[0]) {
          text += `\n${theme.fg("dim", `Page: ${formatInlineQuery(details.defuddle.urls[0], 110)}`)}`;
        }
        return new Text(text, 0, 0);
      }

      text += `\n${theme.fg("muted", `Original request: ${details.query}`)}`;
      if (details.retry) {
        text += `\n${theme.fg("warning", formatRetrySummary(details.retry))}`;
        text += `\n${theme.fg("dim", details.retry.fallbackReason)}`;
      }
      if (details.modelFallback) {
        text += `\n${theme.fg("warning", `Ignored pinned model ${details.modelFallback.from}`)}`;
        text += `\n${theme.fg("dim", details.modelFallback.reason)}`;
      }
      if (details.failure) {
        text += `\n${theme.fg("warning", `Failure kind: ${details.failure.kind}`)}`;
        text += `\n${theme.fg("dim", details.failure.message)}`;
      }
      if (details.defuddle) {
        text += `\n${theme.fg("warning", details.defuddle.directUrlQuery ? "Used Defuddle for direct URL extraction" : "Used Defuddle fallback")}`;
        text += `\n${theme.fg("dim", details.defuddle.reason)}`;
      }
      if (details.opencli) {
        text += `\n${theme.fg("success", `OpenCLI search: ${details.opencli.adapter} (tried ${details.opencli.attemptedAdapters.join(", ")})`)}`;
        text += `\n${theme.fg(
          "dim",
          `Pages fetched: ${details.opencli.pagesFetched}/${details.opencli.pagesAttempted}; summary: ${details.opencli.summaryProvider}${details.opencli.freshnessTimeFilter ? `; time filter: ${details.opencli.freshnessTimeFilter}` : ""}`,
        )}`;
      }
      if (details.deepseekFallback) {
        const fallback = details.deepseekFallback;
        text += `\n${theme.fg(
          fallback.error ? "warning" : "success",
          fallback.error
            ? `Tried the ${fallback.provider} fallback, it did not answer`
            : `Answered by the ${fallback.provider} fallback`,
        )}`;
        text += `\n${theme.fg("dim", fallback.error ?? fallback.reason)}`;
      }
      if (details.statusEvents.length > 0) {
        text += `\n${theme.fg("muted", `Search events (${details.statusEvents.length}):`)}`;
        for (const [index, status] of details.statusEvents.entries()) {
          text += `\n${theme.fg("dim", `  ${index + 1}. ${status}`)}`;
        }
      }
      if (details.searchQueries.length > 0) {
        text += `\n${theme.fg("muted", `Queries (${details.searchQueries.length}):`)}`;
        for (const [index, query] of details.searchQueries.entries()) {
          text += `\n${theme.fg("dim", `  ${index + 1}. ${query}`)}`;
        }
      }
      if (pageActions.length > 0) {
        text += `\n${theme.fg("muted", `Page actions (${pageActions.length}):`)}`;
        for (const [index, pageAction] of pageActions.entries()) {
          text += `\n${theme.fg("dim", `  ${index + 1}. ${pageAction}`)}`;
        }
      }

      const content = result.content.find((part) => part.type === "text");
      if (content?.type === "text") {
        text += `\n\n${formatToolOutput(content.text, theme)}`;
      }

      return new Text(text, 0, 0);
    },
  });

  pi.registerCommand(SETTINGS_COMMAND, {
    description:
      "Configure defaults, budgets, timeouts, and Defuddle behavior for the web_search tool",
    getArgumentCompletions: (prefix) => {
      const lowerPrefix = prefix.toLowerCase();
      const matches = SETTINGS_ARGUMENT_OPTIONS.filter((option) =>
        option.startsWith(lowerPrefix),
      );
      return matches.length > 0
        ? matches.map((value) => ({ value, label: value }))
        : null;
    },
    handler: async (args, ctx) => {
      const trimmedArgs = args.trim();

      if (!trimmedArgs) {
        if (ctx.hasUI) {
          await openSettingsDialog(ctx);
          return;
        }
        notify(ctx, buildSettingsHelp(await loadSettings()));
        return;
      }

      await handleSettingsCommand(trimmedArgs, ctx);
    },
  });
}

async function handleSettingsCommand(
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const settings = await loadSettings();
  const [command, value] = splitArgs(args);

  try {
    switch (command) {
      case "status":
        notify(ctx, buildSettingsHelp(settings));
        return;

      case "reset": {
        const saved = await saveSettings(DEFAULT_WEB_SEARCH_SETTINGS);
        notify(ctx, `Web search settings reset.\n\n${formatSettings(saved)}`);
        return;
      }

      case "provider": {
        const provider = parseProvider(value);
        const saved = await saveSettings({ ...settings, provider });
        notify(ctx, `Web search provider updated to ${saved.provider}.`);
        return;
      }

      case "default-mode": {
        const mode = parseMode(value);
        const saved = await saveSettings({ ...settings, defaultMode: mode });
        notify(ctx, `Default mode updated to ${saved.defaultMode}.`);
        return;
      }

      case "fast-freshness": {
        const freshness = parseFreshness(value);
        const saved = await saveSettings({
          ...settings,
          fastFreshness: freshness,
        });
        notify(ctx, `Fast freshness updated to ${saved.fastFreshness}.`);
        return;
      }

      case "deep-freshness": {
        const freshness = parseFreshness(value);
        const saved = await saveSettings({
          ...settings,
          deepFreshness: freshness,
        });
        notify(ctx, `Deep freshness updated to ${saved.deepFreshness}.`);
        return;
      }

      case "fast-max-sources": {
        const fastMaxSources = parseInteger(
          value,
          1,
          MAX_ALLOWED_SOURCES,
          "fast max sources",
        );
        const saved = await saveSettings({ ...settings, fastMaxSources });
        notify(ctx, `Fast max sources updated to ${saved.fastMaxSources}.`);
        return;
      }

      case "deep-max-sources": {
        const deepMaxSources = parseInteger(
          value,
          1,
          MAX_ALLOWED_SOURCES,
          "deep max sources",
        );
        const saved = await saveSettings({ ...settings, deepMaxSources });
        notify(ctx, `Deep max sources updated to ${saved.deepMaxSources}.`);
        return;
      }

      case "default-max-sources": {
        const maxSources = parseInteger(
          value,
          1,
          MAX_ALLOWED_SOURCES,
          "default max sources",
        );
        const saved = await saveSettings({
          ...settings,
          fastMaxSources: maxSources,
          deepMaxSources: maxSources,
        });
        notify(
          ctx,
          `Fast and deep max sources updated to ${saved.fastMaxSources}.`,
        );
        return;
      }

      case "codex-model": {
        const codexModel = asModel(value);
        const saved = await saveSettings({ ...settings, codexModel });
        notify(
          ctx,
          saved.codexModel
            ? `Web search will run Codex with model ${saved.codexModel}.`
            : "Web search model reset to the Codex config default.",
        );
        return;
      }

      case "defuddle-mode": {
        const defuddleMode = parseDefuddleMode(value);
        const saved = await saveSettings({ ...settings, defuddleMode });
        notify(ctx, `Defuddle mode updated to ${saved.defuddleMode}.`);
        return;
      }

      case "fast-timeout-ms": {
        const fastTimeoutMs = parseTimeoutMs(value, "fast timeout");
        const saved = await saveSettings({ ...settings, fastTimeoutMs });
        notify(ctx, `Fast timeout updated to ${saved.fastTimeoutMs} ms.`);
        return;
      }

      case "deep-timeout-ms": {
        const deepTimeoutMs = parseTimeoutMs(value, "deep timeout");
        const saved = await saveSettings({ ...settings, deepTimeoutMs });
        notify(ctx, `Deep timeout updated to ${saved.deepTimeoutMs} ms.`);
        return;
      }

      case "defuddle-timeout-ms": {
        const defuddleTimeoutMs = parseTimeoutMs(value, "Defuddle timeout");
        const saved = await saveSettings({ ...settings, defuddleTimeoutMs });
        notify(
          ctx,
          `Defuddle timeout updated to ${saved.defuddleTimeoutMs} ms.`,
        );
        return;
      }

      case "fast-query-budget": {
        const fastQueryBudget = parseQueryBudget(value, "fast query budget");
        const saved = await saveSettings({ ...settings, fastQueryBudget });
        notify(ctx, `Fast query budget updated to ${saved.fastQueryBudget}.`);
        return;
      }

      case "deep-query-budget": {
        const deepQueryBudget = parseQueryBudget(value, "deep query budget");
        const saved = await saveSettings({ ...settings, deepQueryBudget });
        notify(ctx, `Deep query budget updated to ${saved.deepQueryBudget}.`);
        return;
      }

      default:
        notify(ctx, buildSettingsHelp(settings));
    }
  } catch (error) {
    notify(
      ctx,
      error instanceof Error ? error.message : String(error),
      "error",
    );
  }
}

async function openSettingsDialog(ctx: ExtensionCommandContext): Promise<void> {
  while (true) {
    const settings = await loadSettings();
    const choice = await ctx.ui.select(
      "Web search settings\nChoose a group. Saved values apply when the tool call omits overrides.",
      [
        "Show current settings",
        `Search provider → ${settings.provider}`,
        `Search defaults → mode ${settings.defaultMode}, fast ${settings.fastFreshness}/${settings.fastMaxSources}, deep ${settings.deepFreshness}/${settings.deepMaxSources}`,
        `Codex runtime → model ${formatCodexModel(settings.codexModel)}`,
        `Defuddle behavior → ${settings.defuddleMode}`,
        `Timeouts → fast ${settings.fastTimeoutMs} ms, deep ${settings.deepTimeoutMs} ms, Defuddle ${settings.defuddleTimeoutMs} ms`,
        `Query budgets → fast ${settings.fastQueryBudget}, deep ${settings.deepQueryBudget}`,
        "Reset to defaults",
      ],
    );

    if (!choice) return;

    if (choice === "Show current settings") {
      await handleSettingsCommand("status", ctx);
      continue;
    }

    if (choice.startsWith("Search provider")) {
      await openProviderSettingsDialog(ctx);
      continue;
    }

    if (choice.startsWith("Search defaults")) {
      await openSearchDefaultsDialog(ctx);
      continue;
    }

    if (choice.startsWith("Codex runtime")) {
      const value = await ctx.ui.input(
        "Codex search model\nPassed to `codex exec -m`. Use `inherit` to follow ~/.codex/config.toml. Models that cannot use the hosted web_search tool perform no search at all.",
        settings.codexModel || "inherit",
      );
      if (!value) continue;
      await handleSettingsCommand(`codex-model ${value}`, ctx);
      continue;
    }

    if (choice.startsWith("Defuddle behavior")) {
      await openDefuddleSettingsDialog(ctx);
      continue;
    }

    if (choice.startsWith("Timeouts")) {
      await openTimeoutSettingsDialog(ctx);
      continue;
    }

    if (choice.startsWith("Query budgets")) {
      await openQueryBudgetSettingsDialog(ctx);
      continue;
    }

    if (choice === "Reset to defaults") {
      await handleSettingsCommand("reset", ctx);
    }
  }
}

async function openProviderSettingsDialog(
  ctx: ExtensionCommandContext,
): Promise<void> {
  const settings = await loadSettings();
  const choice = await ctx.ui.select(
    `Search provider\nCurrent: ${settings.provider}`,
    [
      "auto — OpenCLI search + DeepSeek summary, built-in DeepSeek search fallback",
      "opencli — OpenCLI search + DeepSeek summary only",
      "deepseek — built-in DeepSeek server-side search only",
      "codex — legacy Codex CLI pipeline",
    ],
  );
  if (!choice) return;
  const provider: WebSearchProvider = choice.startsWith("opencli")
    ? "opencli"
    : choice.startsWith("deepseek")
      ? "deepseek"
      : choice.startsWith("codex")
        ? "codex"
        : "auto";
  await handleSettingsCommand(`provider ${provider}`, ctx);
}

async function openSearchDefaultsDialog(
  ctx: ExtensionCommandContext,
): Promise<void> {
  while (true) {
    const settings = await loadSettings();
    const choice = await ctx.ui.select(
      "Search defaults\nUsed when the tool call omits mode, freshness, or maxSources.",
      [
        `Default mode → ${settings.defaultMode}`,
        `Fast freshness → ${settings.fastFreshness}`,
        `Deep freshness → ${settings.deepFreshness}`,
        `Fast max sources → ${settings.fastMaxSources}`,
        `Deep max sources → ${settings.deepMaxSources}`,
        "Back",
      ],
    );

    if (!choice || choice === "Back") return;

    if (choice.startsWith("Default mode")) {
      const mode = await ctx.ui.select(
        "Default mode\nUsed when the tool call does not set mode.",
        ["fast — quick lookup", "deep — broader research"],
      );
      if (!mode) continue;
      await handleSettingsCommand(
        `default-mode ${mode.startsWith("deep") ? "deep" : "fast"}`,
        ctx,
      );
      continue;
    }

    if (choice.startsWith("Fast freshness")) {
      const freshness = await ctx.ui.select(
        "Fast freshness\nDefault freshness for fast searches when the tool call does not override it.",
        [
          "cached — faster and usually enough for stable topics",
          "live — fresher results for time-sensitive lookups",
        ],
      );
      if (!freshness) continue;
      await handleSettingsCommand(
        `fast-freshness ${freshness.startsWith("live") ? "live" : "cached"}`,
        ctx,
      );
      continue;
    }

    if (choice.startsWith("Deep freshness")) {
      const freshness = await ctx.ui.select(
        "Deep freshness\nDefault freshness for deep research when the tool call does not override it.",
        [
          "cached — use cached search results",
          "live — prefer the freshest search results",
        ],
      );
      if (!freshness) continue;
      await handleSettingsCommand(
        `deep-freshness ${freshness.startsWith("live") ? "live" : "cached"}`,
        ctx,
      );
      continue;
    }

    if (choice.startsWith("Fast max sources")) {
      const value = await ctx.ui.input(
        "Fast max sources\nDefault source cap for fast mode when the tool call omits maxSources.",
        String(settings.fastMaxSources),
      );
      if (!value) continue;
      await handleSettingsCommand(`fast-max-sources ${value}`, ctx);
      continue;
    }

    if (choice.startsWith("Deep max sources")) {
      const value = await ctx.ui.input(
        "Deep max sources\nDefault source cap for deep mode when the tool call omits maxSources.",
        String(settings.deepMaxSources),
      );
      if (!value) continue;
      await handleSettingsCommand(`deep-max-sources ${value}`, ctx);
    }
  }
}

async function openDefuddleSettingsDialog(
  ctx: ExtensionCommandContext,
): Promise<void> {
  while (true) {
    const settings = await loadSettings();
    const choice = await ctx.ui.select(
      "Defuddle behavior\nControls direct URL extraction and optional single-URL fallback after Codex fails.",
      [`Mode → ${settings.defuddleMode}`, "Back"],
    );

    if (!choice || choice === "Back") return;

    const mode = await ctx.ui.select(
      "Choose the Defuddle mode\nDirect only affects URL-only queries. Fallback stays restricted to single-URL extraction-style requests.",
      [
        "off — never use Defuddle",
        "direct — use Defuddle immediately for URL-only queries",
        "fallback — only try Defuddle after Codex fails on supported extraction requests",
        "both — allow direct URL extraction and supported fallback",
      ],
    );

    if (!mode) continue;

    const nextMode = mode.startsWith("off")
      ? "off"
      : mode.startsWith("direct")
        ? "direct"
        : mode.startsWith("fallback")
          ? "fallback"
          : "both";
    await handleSettingsCommand(`defuddle-mode ${nextMode}`, ctx);
  }
}

async function openTimeoutSettingsDialog(
  ctx: ExtensionCommandContext,
): Promise<void> {
  while (true) {
    const settings = await loadSettings();
    const choice = await ctx.ui.select(
      "Timeouts\nHow long each backend gets before the run is cancelled.",
      [
        `Fast timeout → ${settings.fastTimeoutMs} ms`,
        `Deep timeout → ${settings.deepTimeoutMs} ms`,
        `Defuddle timeout → ${settings.defuddleTimeoutMs} ms`,
        "Back",
      ],
    );

    if (!choice || choice === "Back") return;

    if (choice.startsWith("Fast timeout")) {
      const value = await ctx.ui.input(
        "Fast timeout (ms)\nShorter limits keep quick lookups snappy.",
        String(settings.fastTimeoutMs),
      );
      if (!value) continue;
      await handleSettingsCommand(`fast-timeout-ms ${value}`, ctx);
      continue;
    }

    if (choice.startsWith("Deep timeout")) {
      const value = await ctx.ui.input(
        "Deep timeout (ms)\nLonger limits give Codex more room for broader research.",
        String(settings.deepTimeoutMs),
      );
      if (!value) continue;
      await handleSettingsCommand(`deep-timeout-ms ${value}`, ctx);
      continue;
    }

    const value = await ctx.ui.input(
      "Defuddle timeout (ms)\nApplies only when Defuddle is used.",
      String(settings.defuddleTimeoutMs),
    );
    if (!value) continue;
    await handleSettingsCommand(`defuddle-timeout-ms ${value}`, ctx);
  }
}

async function openQueryBudgetSettingsDialog(
  ctx: ExtensionCommandContext,
): Promise<void> {
  while (true) {
    const settings = await loadSettings();
    const choice = await ctx.ui.select(
      "Query budgets\nLimits how many distinct web searches Codex can issue per run.",
      [
        `Fast query budget → ${settings.fastQueryBudget}`,
        `Deep query budget → ${settings.deepQueryBudget}`,
        "Back",
      ],
    );

    if (!choice || choice === "Back") return;

    if (choice.startsWith("Fast query budget")) {
      const value = await ctx.ui.input(
        "Fast query budget\nFast mode warns near the limit and may auto-escalate once when defaults are in use.",
        String(settings.fastQueryBudget),
      );
      if (!value) continue;
      await handleSettingsCommand(`fast-query-budget ${value}`, ctx);
      continue;
    }

    const value = await ctx.ui.input(
      "Deep query budget\nIncrease this only when you want deeper Codex research loops.",
      String(settings.deepQueryBudget),
    );
    if (!value) continue;
    await handleSettingsCommand(`deep-query-budget ${value}`, ctx);
  }
}

function buildSettingsHelp(settings: WebSearchSettings): string {
  return [
    "Current web search settings:",
    formatSettings(settings),
    "",
    "Commands:",
    "Provider:",
    `/${SETTINGS_COMMAND} provider <auto|opencli|deepseek|codex>`,
    "",
    "Search defaults:",
    `/${SETTINGS_COMMAND} default-mode <fast|deep>`,
    `/${SETTINGS_COMMAND} fast-freshness <cached|live>`,
    `/${SETTINGS_COMMAND} deep-freshness <cached|live>`,
    `/${SETTINGS_COMMAND} fast-max-sources <1-${MAX_ALLOWED_SOURCES}>`,
    `/${SETTINGS_COMMAND} deep-max-sources <1-${MAX_ALLOWED_SOURCES}>`,
    `/${SETTINGS_COMMAND} default-max-sources <1-${MAX_ALLOWED_SOURCES}>  (legacy alias: sets both)`,
    "",
    "Codex runtime:",
    `/${SETTINGS_COMMAND} codex-model <model|inherit>`,
    "",
    "Defuddle behavior:",
    `/${SETTINGS_COMMAND} defuddle-mode <off|direct|fallback|both>`,
    "",
    "Timeouts:",
    `/${SETTINGS_COMMAND} fast-timeout-ms <${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}>`,
    `/${SETTINGS_COMMAND} deep-timeout-ms <${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}>`,
    `/${SETTINGS_COMMAND} defuddle-timeout-ms <${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}>`,
    "",
    "Query budgets:",
    `/${SETTINGS_COMMAND} fast-query-budget <${MIN_QUERY_BUDGET}-${MAX_QUERY_BUDGET}>`,
    `/${SETTINGS_COMMAND} deep-query-budget <${MIN_QUERY_BUDGET}-${MAX_QUERY_BUDGET}>`,
    "",
    `/${SETTINGS_COMMAND} status`,
    `/${SETTINGS_COMMAND} reset`,
  ].join("\n");
}

function splitArgs(args: string): [string, string] {
  const trimmed = args.trim();
  const separatorIndex = trimmed.indexOf(" ");
  if (separatorIndex === -1) {
    return [trimmed, ""];
  }
  return [
    trimmed.slice(0, separatorIndex),
    trimmed.slice(separatorIndex + 1).trim(),
  ];
}

function parseProvider(value: string): WebSearchProvider {
  if (
    value === "auto" ||
    value === "opencli" ||
    value === "deepseek" ||
    value === "codex"
  ) {
    return value;
  }
  throw new Error(
    `Invalid provider: ${value}. Expected auto, opencli, deepseek, or codex.`,
  );
}

function parseMode(value: string): SearchMode {
  if (value === "fast" || value === "deep") {
    return value;
  }
  throw new Error(`Invalid mode: ${value}. Expected fast or deep.`);
}

function parseFreshness(value: string): SearchFreshness {
  if (value === "cached" || value === "live") {
    return value;
  }
  throw new Error(`Invalid freshness: ${value}. Expected cached or live.`);
}

function parseDefuddleMode(value: string): DefuddleMode {
  if (
    value === "off" ||
    value === "direct" ||
    value === "fallback" ||
    value === "both"
  ) {
    return value;
  }
  throw new Error(
    `Invalid Defuddle mode: ${value}. Expected off, direct, fallback, or both.`,
  );
}

function parseTimeoutMs(value: string, label: string): number {
  return parseInteger(value, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, label);
}

function parseQueryBudget(value: string, label: string): number {
  return parseInteger(value, MIN_QUERY_BUDGET, MAX_QUERY_BUDGET, label);
}

function parseInteger(
  value: string,
  min: number,
  max: number,
  label: string,
): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== value.trim()) {
    throw new Error(`Invalid ${label}: ${value}. Expected an integer.`);
  }
  if (parsed < min || parsed > max) {
    throw new Error(`Invalid ${label}: ${value}. Expected ${min}-${max}.`);
  }
  return parsed;
}

function notify(
  ctx: Pick<ExtensionCommandContext, "hasUI" | "ui">,
  message: string,
  level: "info" | "warning" | "error" = "info",
): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, level);
    return;
  }
  console.log(message);
}

function hasRenderableResultDetails(
  details: Partial<CodexWebSearchDetails> | undefined,
): details is CodexWebSearchDetails {
  return (
    !!details &&
    (details.mode === "fast" || details.mode === "deep") &&
    (details.freshness === "cached" || details.freshness === "live") &&
    typeof details.query === "string" &&
    typeof details.sourceCount === "number" &&
    typeof details.searchCount === "number" &&
    Array.isArray(details.searchQueries) &&
    (details.pageActions === undefined || Array.isArray(details.pageActions)) &&
    Array.isArray(details.statusEvents) &&
    Array.isArray(details.sources) &&
    typeof details.summary === "string" &&
    typeof details.truncated === "boolean"
  );
}

function formatCollapsedResultDetail(
  details: CodexWebSearchDetails,
  pageActions: string[],
): string | undefined {
  if (details.failure) {
    return formatInlineQuery(details.failure.message, 110);
  }
  if (details.latestQuery) {
    return `Last query: ${formatInlineQuery(details.latestQuery, 110)}`;
  }
  const lastPageAction = pageActions[pageActions.length - 1];
  return lastPageAction ? formatInlineQuery(lastPageAction, 110) : undefined;
}

function renderProgress(
  details: WebSearchProgressDetails | undefined,
  expanded: boolean,
  theme: {
    fg: (color: "warning" | "dim" | "muted", text: string) => string;
  },
  keybindings: Pick<KeybindingHints, "keyHint">,
): string {
  const searchCount = details?.searchCount ?? 0;
  const mode = details?.mode ?? "fast";
  const freshness = details?.freshness ?? "cached";
  const statusText = details?.statusText ?? "Searching the web";
  const statusEvents = details?.statusEvents ?? [];
  const pageActions = details?.pageActions ?? [];

  let text = theme.fg("warning", statusText);
  text += theme.fg(
    "muted",
    ` [${mode}/${freshness}] · ${searchCount} ${searchCount === 1 ? "query" : "queries"} so far`,
  );

  if (!expanded) {
    text += theme.fg(
      "dim",
      ` (${keybindings.keyHint("app.tools.expand", "to expand")})`,
    );
    if (statusEvents.length > 0) {
      text += `\n${theme.fg("dim", formatInlineQuery(statusEvents[statusEvents.length - 1], 110))}`;
    } else if (details?.latestQuery) {
      text += `\n${theme.fg("dim", `Latest: ${formatInlineQuery(details.latestQuery, 110)}`)}`;
    } else if (pageActions.length > 0) {
      text += `\n${theme.fg("dim", formatInlineQuery(pageActions[pageActions.length - 1], 110))}`;
    }
    return text;
  }

  if (statusEvents.length > 0) {
    text += `\n${theme.fg("muted", `Search events (${statusEvents.length}):`)}`;
    for (const [index, status] of statusEvents.entries()) {
      text += `\n${theme.fg("dim", `  ${index + 1}. ${status}`)}`;
    }
  }

  if (details?.searchQueries.length) {
    text += `\n${theme.fg("muted", `Queries (${details.searchQueries.length}):`)}`;
    for (const [index, query] of details.searchQueries.entries()) {
      text += `\n${theme.fg("dim", `  ${index + 1}. ${query}`)}`;
    }
  }

  if (pageActions.length > 0) {
    text += `\n${theme.fg("muted", `Page actions (${pageActions.length}):`)}`;
    for (const [index, pageAction] of pageActions.entries()) {
      text += `\n${theme.fg("dim", `  ${index + 1}. ${pageAction}`)}`;
    }
  }

  if (
    !details ||
    (details.searchQueries.length === 0 &&
      pageActions.length === 0 &&
      statusEvents.length === 0)
  ) {
    text += `\n${theme.fg("dim", "Waiting for search activity...")}`;
  }

  return text;
}

function formatFailureLabel(failure: CodexFailureDetails): string {
  switch (failure.kind) {
    case "transport":
      return "Web search transport issue";
    case "rate_limit":
      return "Web search rate-limited";
    case "timeout":
      return "Web search timed out";
    case "budget":
      return "Web search budget exhausted";
    case "schema":
    case "empty_result":
      return "Web search returned no usable result";
    case "search_unavailable":
      return "Web search ran without searching";
    case "auth":
      return "Web search authentication issue";
    case "missing_cli":
      return "Web search command not found";
    case "local_config":
      return "Web search misconfigured";
    case "cancelled":
      return "Web search cancelled";
    default:
      return "Web search degraded";
  }
}

function formatRetrySummary(retry: RetryProvenance): string {
  if (/budget/i.test(retry.fallbackReason)) {
    return `Auto-escalated to deep/live after fast/${retry.originalFreshness} hit its query budget`;
  }

  if (/timed out/i.test(retry.fallbackReason)) {
    return `Auto-escalated to deep/live after fast/${retry.originalFreshness} timed out`;
  }

  if (
    /reconnect|reconnecting|websocket|transport|stream disconnected/i.test(
      retry.fallbackReason,
    )
  ) {
    return `Auto-escalated to deep/live after fast/${retry.originalFreshness} lost its Codex transport`;
  }

  if (/rate limit|too many requests|quota|429/i.test(retry.fallbackReason)) {
    return `Auto-escalated to deep/live after fast/${retry.originalFreshness} hit a rate limit`;
  }

  return `Retried as deep/live after fast/${retry.originalFreshness} failed`;
}

function looksLikeFailureText(text: string): boolean {
  return /\b(failed|timed out|exceeded|error|could not|invalid|missing|cancelled|authentication)\b/i.test(
    text,
  );
}

function formatToolOutput(
  text: string,
  theme: {
    fg: (color: "toolOutput", text: string) => string;
  },
): string {
  return text
    .split("\n")
    .map((line) => theme.fg("toolOutput", line))
    .join("\n");
}

function formatInlineQuery(query: unknown, maxLength = 90): string {
  const text = typeof query === "string" ? query.trim() : "";
  if (!text) return "…";
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}
