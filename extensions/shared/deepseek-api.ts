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

export const findDeepSeekApiKeys = async (
  options: FindDeepSeekApiKeyOptions = {},
): Promise<DeepSeekApiKeyResult[]> => {
  const candidates: DeepSeekApiKeyResult[] = [];
  const seen = new Set<string>();
  const add = (apiKey: string | undefined, source: DeepSeekApiKeySource) => {
    const trimmed = apiKey?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push({ apiKey: trimmed, source });
  };

  add(await options.getApiKeyForProvider?.("deepseek"), "model_registry");
  const env = options.env ?? process.env;
  add(env.ANTHROPIC_AUTH_TOKEN, "ANTHROPIC_AUTH_TOKEN");
  add(env.DEEPSEEK_API_KEY, "DEEPSEEK_API_KEY");
  return candidates;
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
