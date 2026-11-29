// ROUTER_* settings for calling the router LLM from this machine. The defaults
// are what the stack deploys (infra/cdk.json context), so a local run uses the
// same models as the Lambdas; environment variables override them.

import { readFileSync } from "node:fs";
import { REPO_ROOT } from "./paths.js";
import { awsRegion } from "./stack.js";

type Env = Record<string, string | undefined>;
type Context = Record<string, unknown>;

function cdkContext(): Context {
  const cdkJson = JSON.parse(readFileSync(`${REPO_ROOT}infra/cdk.json`, "utf8")) as { context?: Context };
  return cdkJson.context ?? {};
}

/** The variables routerLlmConfigFromEnv reads, as the stack sets them from the context (infra/lib/govagent-stack.ts). */
export function routerEnv(env: Env = process.env, context: Context = cdkContext()): Env {
  const deployed = (key: string): string | undefined => {
    const value = context[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const provider = env["ROUTER_PROVIDER"]?.trim() || deployed("routerProvider");
  const modelId = env["ROUTER_MODEL_ID"]?.trim() || deployed("routerModelId");
  // Thinking level and fallback belong to the deployed model. A different provider or
  // model from the environment must not inherit them: a Gemini fallback id would be sent to Bedrock.
  const isDeployedModel =
    provider?.toLowerCase() === deployed("routerProvider")?.toLowerCase() && modelId === deployed("routerModelId");
  const tuning = (name: string, key: string) => env[name] ?? (isDeployedModel ? deployed(key) : undefined);
  return {
    AWS_REGION: awsRegion(env),
    ROUTER_PROVIDER: provider,
    ROUTER_MODEL_ID: modelId,
    ROUTER_THINKING_LEVEL: tuning("ROUTER_THINKING_LEVEL", "routerThinkingLevel"),
    ROUTER_FALLBACK_MODEL_ID: tuning("ROUTER_FALLBACK_MODEL_ID", "routerFallbackModelId"),
    ROUTER_FALLBACK_THINKING_LEVEL: tuning("ROUTER_FALLBACK_THINKING_LEVEL", "routerFallbackThinkingLevel"),
  };
}
