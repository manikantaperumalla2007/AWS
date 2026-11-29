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
  /** Gemini only, for modelId (levels differ per model), e.g. "MINIMAL". */
  thinkingLevel?: string;
  /** Same provider, tried once when the primary model is overloaded, unreachable or too slow. */
  fallbackModelId?: string;
  /** Gemini only, for fallbackModelId. Unset = that model's default thinking. */
  fallbackThinkingLevel?: string;
}

/**
 * Reads ROUTER_PROVIDER (bedrock | gemini, default bedrock), ROUTER_MODEL_ID
 * (required), ROUTER_THINKING_LEVEL (optional, Gemini), ROUTER_FALLBACK_MODEL_ID
 * (optional) and ROUTER_FALLBACK_THINKING_LEVEL (optional, Gemini) from env.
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
  const fallbackThinkingLevel = env["ROUTER_FALLBACK_THINKING_LEVEL"]?.trim();
  return {
    provider,
    modelId,
    ...(region ? { region } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    // A fallback equal to the primary would only repeat the failed call.
    ...(fallbackModelId && fallbackModelId !== modelId
      ? { fallbackModelId, ...(fallbackThinkingLevel ? { fallbackThinkingLevel } : {}) }
      : {}),
  };
}

// Time budget. The process and inbound Lambdas time out at 240 s and the
// sweeper at 90 s, so every router call is bounded here:
// - Gemini with a fallback model: the primary gets 15 s and no retry (the
//   fallback is the retry), then the fallback gets 15 s and no retry. One
//   complete() takes at most ~30 s.
// - Gemini alone (the client's defaults): 25 s per request and one retry of a
//   429/5xx after a wait of at most 10 s; a timeout is not retried. One
//   complete() normally stays under ~35 s (error responses come back fast), at
//   worst 60 s.
// - Bedrock: one complete() is cut off after 60 s, SDK retries included.
// - callJson makes at most 2 complete() calls (the second only after invalid JSON).
// So with a fallback (the deployed setup) one callJson takes at most ~60 s: the
// sweeper's single supervisor call fits in its 90 s, and planning + extractor,
// or two supervisor calls for one inbound message, take at most ~120 s, well
// under 240 s.
const GEMINI_WITH_FALLBACK = { timeoutMs: 15_000, maxRetries: 0 } as const;

function clientFor(
  config: RouterLlmConfig,
  modelId: string,
  thinkingLevel: string | undefined,
  geminiLimits: { timeoutMs?: number; maxRetries?: number },
): LlmClient {
  if (config.provider === "bedrock") {
    return new BedrockLlmClient(modelId, config.region ? { region: config.region } : {});
  }
  if (!config.apiKey) throw new Error("Gemini provider needs an API key");
  return new GeminiLlmClient(modelId, {
    apiKey: config.apiKey,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...geminiLimits,
  });
}

/** `onFallback` is called with the primary model's error each time the fallback model is used. */
export function createLlmClient(config: RouterLlmConfig, onFallback?: (err: unknown) => void): LlmClient {
  const { fallbackModelId } = config;
  if (!fallbackModelId) return clientFor(config, config.modelId, config.thinkingLevel, {});
  return new FallbackLlmClient(
    clientFor(config, config.modelId, config.thinkingLevel, GEMINI_WITH_FALLBACK),
    clientFor(config, fallbackModelId, config.fallbackThinkingLevel, GEMINI_WITH_FALLBACK),
    onFallback,
  );
}
