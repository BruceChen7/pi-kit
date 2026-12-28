export const DEEPSEEK_ANTHROPIC_BASE = "https://api.deepseek.com/anthropic";
export const DEFAULT_DEEPSEEK_MODEL = "deepseek-v4-flash";

export type DeepSeekApiKeySource =
  | "model_registry"
  | "ANTHROPIC_AUTH_TOKEN"
  | "DEEPSEEK_API_KEY";

export type DeepSeekApiKeyResult = {
  apiKey: string;
  source: DeepSeekApiKeySource;
};

export type FindDeepSeekApiKeyOptions = {
  getApiKeyForProvider?: (
    provider: string,
  ) => Promise<string | undefined> | string | undefined;
  env?: NodeJS.ProcessEnv;
};

export const findDeepSeekApiKey = async (
  options: FindDeepSeekApiKeyOptions = {},
): Promise<DeepSeekApiKeyResult | undefined> => {
  const registryKey = (
    await options.getApiKeyForProvider?.("deepseek")
  )?.trim();
  if (registryKey) {
    return { apiKey: registryKey, source: "model_registry" };
  }

  const env = options.env ?? process.env;
  const anthropicToken = env.ANTHROPIC_AUTH_TOKEN?.trim();
  if (anthropicToken) {
    return { apiKey: anthropicToken, source: "ANTHROPIC_AUTH_TOKEN" };
  }

  const deepseekKey = env.DEEPSEEK_API_KEY?.trim();
  if (deepseekKey) {
    return { apiKey: deepseekKey, source: "DEEPSEEK_API_KEY" };
  }

  return undefined;
};

export const parseDeepSeekErrorMessage = (text: string): string | undefined => {
  try {
    const payload = JSON.parse(text) as { error?: { message?: unknown } };
    const message = payload.error?.message;
    return typeof message === "string" && message.trim()
      ? message.trim()
      : undefined;
  } catch {
    return undefined;
  }
};

export const readDeepSeekError = async (
  response: Response,
): Promise<string> => {
  const text = await response.text().catch(() => "");
  return (
    parseDeepSeekErrorMessage(text) ||
    response.statusText ||
    text.slice(0, 200) ||
    "no detail in the response"
  );
};
