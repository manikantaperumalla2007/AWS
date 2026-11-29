import { BedrockLlmClient } from "./bedrock.js";
import type { LlmClient, LlmProvider } from "./client.js";
import { GeminiLlmClient } from "./gemini.js";

export * from "./bedrock.js";
export * from "./client.js";
export * from "./gemini.js";
export * from "./json.js";

export interface RouterLlmConfig {
  provider: LlmProvider;
  modelId: string;
  /** Bedrock region (defaults to the SDK's region resolution). */
  region?: string;
  /** Gemini only. Load it from SSM SecureString /govagent/gemini-api-key; never from code. */
  apiKey?: string;
  /** Gemini only, e.g. "LOW". */
  thinkingLevel?: string;
}

/**
 * Reads ROUTER_PROVIDER (bedrock | gemini, default bedrock), ROUTER_MODEL_ID
 * (required) and ROUTER_THINKING_LEVEL (optional, Gemini) from env.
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
  return {
    provider,
    modelId,
    ...(region ? { region } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

export function createLlmClient(config: RouterLlmConfig): LlmClient {
  if (config.provider === "bedrock") {
    return new BedrockLlmClient(config.modelId, config.region ? { region: config.region } : {});
  }
  if (!config.apiKey) throw new Error("Gemini provider needs an API key");
  return new GeminiLlmClient(config.modelId, {
    apiKey: config.apiKey,
    ...(config.thinkingLevel ? { thinkingLevel: config.thinkingLevel } : {}),
  });
}
