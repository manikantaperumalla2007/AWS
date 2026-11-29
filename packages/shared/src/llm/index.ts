import { BedrockLlmClient } from "./bedrock.js";
import type { LlmClient, LlmProvider } from "./client.js";
import { FallbackLlmClient } from "./fallback.js";
import { GeminiLlmClient } from "./gemini.js";

export * from "./bedrock.js";
export * from "./client.js";
export * from "./fallback.js";
export * from "./gemini.js";
export * from "./json.js";

export interface RouterLlmConfig {
  provider: LlmProvider;
  modelId: string;
  /** Bedrock region (defaults to the SDK's region resolution). */
  region?: string;
  /** Gemini only. Load it from SSM SecureString /govagent/gemini-api-key; never from code. */
  apiKey?: string;
  /** Gemini only, applies to modelId only (levels differ per model), e.g. "MINIMAL". */
  thinkingLevel?: string;
  /** Same provider, tried when the primary model is overloaded or unreachable. Uses the model's default thinking. */
  fallbackModelId?: string;
}

/**
 * Reads ROUTER_PROVIDER (bedrock | gemini, default bedrock), ROUTER_MODEL_ID
 * (required), ROUTER_THINKING_LEVEL (optional, Gemini) and
 * ROUTER_FALLBACK_MODEL_ID (optional) from env.
 * The Gemini API key is not read from env here; pass it in.
 */
export function routerLlmConfigFromEnv(env: Record<string, string | undefined> = process.env): RouterLlmConfig {
  const provider = (env["ROUTER_PROVIDER"] ?? "bedrock").trim().toLowerCase();
  if (provider !== "bedrock" && provider !== "gemini") {
    throw new Error(`ROUTER_PROVIDER must be "bedrock" or "gemini", got "${provider}"`);
  }
  const modelId = env["ROUTER_MODEL_ID"]?.trim();
  if (!modelId) throw new Error("ROUTER_MODEL_ID is not set");
  const region = env["AWS_REGION"] ?? env["AWS_DEFAULT_REGION"];
  const thinkingLevel = env["ROUTER_THINKING_LEVEL"]?.trim();
  const fallbackModelId = env["ROUTER_FALLBACK_MODEL_ID"]?.trim();
  return {
    provider,
    modelId,
    ...(region ? { region } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(fallbackModelId && fallbackModelId !== modelId ? { fallbackModelId } : {}),
  };
}

function singleClient(config: RouterLlmConfig, modelId: string, primary: boolean): LlmClient {
  if (config.provider === "bedrock") {
    return new BedrockLlmClient(modelId, config.region ? { region: config.region } : {});
  }
  if (!config.apiKey) throw new Error("Gemini provider needs an API key");
  return new GeminiLlmClient(modelId, {
    apiKey: config.apiKey,
    // The thinking level is set for the primary model only: levels differ per model.
    ...(primary && config.thinkingLevel ? { thinkingLevel: config.thinkingLevel } : {}),
    // A fallback model with default thinking can take longer than the fast primary.
    ...(primary ? {} : { timeoutMs: 45_000 }),
  });
}

export function createLlmClient(config: RouterLlmConfig, onFallback?: (err: unknown) => void): LlmClient {
  const primary = singleClient(config, config.modelId, true);
  if (!config.fallbackModelId) return primary;
  return new FallbackLlmClient(primary, singleClient(config, config.fallbackModelId, false), onFallback);
}
