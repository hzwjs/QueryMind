import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createProvider } from "@earendil-works/pi-ai/models";
import type { Model } from "@earendil-works/pi-ai";

const providerId = "magpie";
const defaultBaseUrl = "http://127.0.0.1:3425/v1";
const defaultModelId = "auto/gpt-6.1-sol";

export function magpieProvider() {
  const baseUrl = process.env.MAGPIE_BASE_URL ?? defaultBaseUrl;
  const modelId = process.env.MAGPIE_MODEL ?? defaultModelId;
  const contextWindow = capacity("MAGPIE_CONTEXT_WINDOW", 1_048_576);
  const maxTokens = capacity("MAGPIE_MAX_OUTPUT_TOKENS", 128_000);
  const maxRequestBytes = process.env.MAGPIE_MAX_REQUEST_BYTES?.trim()
    ? capacity("MAGPIE_MAX_REQUEST_BYTES") : undefined;
  if (maxTokens >= contextWindow) throw new Error("模型输出上限须小于上下文窗口。");
  capacity("MAGPIE_INPUT_LIMIT", contextWindow);
  const model: Model<"openai-completions"> = {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: providerId,
    baseUrl,
    input: ["text"],
    reasoning: true,
    contextWindow,
    maxTokens,
    ...(maxRequestBytes === undefined ? {} : { inputLimits: { maxRequestBytes } }),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { sendSessionAffinityHeaders: true },
  };
  return createProvider<"openai-completions">({
    id: providerId,
    name: "Magpie local OpenAI-compatible service",
    baseUrl,
    auth: {
      apiKey: {
        name: "Magpie API key",
        resolve: async ({ ctx, credential, signal }: {
          ctx: { env: (name: string) => Promise<string | undefined> };
          credential?: { key?: string };
          signal: AbortSignal;
        }) => {
          signal.throwIfAborted();
          const key = credential?.key ?? await ctx.env("MAGPIE_API_KEY");
          signal.throwIfAborted();
          return key ? { auth: { apiKey: key }, source: credential?.key ? "stored credential" : "MAGPIE_API_KEY" } : undefined;
        },
      },
    },
    models: [model],
    api: openAICompletionsApi(),
  });
}

function capacity(name: string, fallback?: number) {
  const value = Number(process.env[name]?.trim() || fallback);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 须为正整数。`);
  return value;
}
