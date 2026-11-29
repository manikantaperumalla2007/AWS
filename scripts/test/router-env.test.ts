import { readFileSync } from "node:fs";
import { routerLlmConfigFromEnv } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../lib/paths.js";
import { routerEnv } from "../lib/router-env.js";

const context = {
  routerProvider: "gemini",
  routerModelId: "gemini-main",
  routerThinkingLevel: "MINIMAL",
  routerFallbackModelId: "gemini-spare",
  routerFallbackThinkingLevel: "LOW",
};

describe("routerEnv", () => {
  it("defaults to the router settings in infra/cdk.json, the ones the stack deploys", () => {
    const deployed = (JSON.parse(readFileSync(`${REPO_ROOT}infra/cdk.json`, "utf8")) as { context: Record<string, string> }).context;
    expect(deployed["routerProvider"]).toBeTruthy();
    expect(deployed["routerModelId"]).toBeTruthy();
    expect(routerEnv({})).toEqual({
      AWS_REGION: "ap-south-1",
      ROUTER_PROVIDER: deployed["routerProvider"],
      ROUTER_MODEL_ID: deployed["routerModelId"],
      ROUTER_THINKING_LEVEL: deployed["routerThinkingLevel"] || undefined,
      ROUTER_FALLBACK_MODEL_ID: deployed["routerFallbackModelId"] || undefined,
      ROUTER_FALLBACK_THINKING_LEVEL: deployed["routerFallbackThinkingLevel"] || undefined,
    });
    // The result is a config the router code accepts.
    expect(routerLlmConfigFromEnv(routerEnv({}))).toMatchObject({
      provider: deployed["routerProvider"],
      modelId: deployed["routerModelId"],
    });
  });

  it("maps every context key to the variable the Lambdas get", () => {
    expect(routerLlmConfigFromEnv(routerEnv({ AWS_DEFAULT_REGION: "eu-west-1" }, context))).toEqual({
      provider: "gemini",
      modelId: "gemini-main",
      region: "eu-west-1",
      thinkingLevel: "MINIMAL",
      fallbackModelId: "gemini-spare",
      fallbackThinkingLevel: "LOW",
    });
  });

  it("lets the environment override single settings of the deployed model", () => {
    const env = routerEnv({ ROUTER_THINKING_LEVEL: "HIGH", ROUTER_FALLBACK_MODEL_ID: "" }, context);
    expect(routerLlmConfigFromEnv(env)).toEqual({
      provider: "gemini",
      modelId: "gemini-main",
      region: "ap-south-1",
      thinkingLevel: "HIGH",
    });
  });

  it("does not give another provider or model the deployed model's thinking level and fallback", () => {
    const bedrock = routerEnv({ ROUTER_PROVIDER: "bedrock", ROUTER_MODEL_ID: "in.anthropic.claude-sonnet-5" }, context);
    expect(routerLlmConfigFromEnv(bedrock)).toEqual({
      provider: "bedrock",
      modelId: "in.anthropic.claude-sonnet-5",
      region: "ap-south-1",
    });
    const otherGemini = routerEnv({ ROUTER_MODEL_ID: "gemini-other", ROUTER_FALLBACK_MODEL_ID: "gemini-spare" }, context);
    expect(routerLlmConfigFromEnv(otherGemini)).toEqual({
      provider: "gemini",
      modelId: "gemini-other",
      region: "ap-south-1",
      fallbackModelId: "gemini-spare",
    });
  });
});
