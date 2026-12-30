import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SUMMARY_TIMEOUT_MS } from "./constants.js";
import type { SummaryCompletion } from "./summary.js";

type SummaryContext = Pick<ExtensionContext, "model" | "modelRegistry">;

// pi-ai 只在 thinking level `off` 被视为可用时才向服务商发送显式的关闭字段；
// summary 是一次性抽取，删掉 `off: null` 让它走显式关闭路径。
function withThinkingOffSupported(model: Model<never>): Model<never> {
  if (model.thinkingLevelMap?.off !== null) {
    return model;
  }
  const { off: _off, ...thinkingLevelMap } = model.thinkingLevelMap;
  return { ...model, thinkingLevelMap };
}

const mergeTimeoutSignal = (
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal => {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
};

export function createBuiltinSummaryCompletion(
  ctx: SummaryContext,
): SummaryCompletion {
  return async ({ systemPrompt, userPrompt, maxTokens, signal }) => {
    const model = ctx.model;
    if (!model) {
      throw new Error(
        "No active Pi model available for web search summary. Select a model and retry.",
      );
    }

    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(
      model as Model<never>,
    );
    if (!auth.ok || !auth.apiKey) {
      throw new Error(
        `No credentials available for the active Pi model ${model.provider}/${model.id}.`,
      );
    }

    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    const response = await completeSimple(
      withThinkingOffSupported(model as Model<never>),
      {
        systemPrompt,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: userPrompt }],
            timestamp: Date.now(),
          },
        ],
      },
      {
        apiKey: auth.apiKey,
        headers: auth.headers,
        env: auth.env,
        maxTokens,
        cacheRetention: "none",
        signal: mergeTimeoutSignal(signal, SUMMARY_TIMEOUT_MS),
      },
    );

    if (response.stopReason === "aborted") {
      throw new Error("Built-in summary request was aborted.");
    }
    if (response.stopReason === "error") {
      throw new Error(
        response.errorMessage || "Built-in summary provider failed.",
      );
    }

    return response.content
      .filter(
        (part): part is { type: "text"; text: string } =>
          part.type === "text" && typeof part.text === "string",
      )
      .map((part) => part.text)
      .join("\n")
      .trim();
  };
}
