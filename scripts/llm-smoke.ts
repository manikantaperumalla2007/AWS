// One real router call, to check the LLM provider works end to end.
//
//   npm run llm:smoke                       # the deployed router settings (infra/cdk.json)
//   ROUTER_PROVIDER=bedrock ROUTER_MODEL_ID=in.anthropic.claude-sonnet-5 npm run llm:smoke
//   npm run llm:smoke -- "meri bijli ka bill galat aaya hai"
//
// ROUTER_* environment variables override infra/cdk.json (scripts/lib/router-env.ts).
// The Gemini API key is read from SSM SecureString /govagent/gemini-api-key and
// never printed. Plans against data/sites.json with a dummy profile; only field
// NAMES reach the model.

import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  PLANNING_SYSTEM_PROMPT,
  PlanningOutputSchema,
  buildPlanningInput,
  callJson,
  createLlmClient,
  detectLanguage,
  routerLlmConfigFromEnv,
} from "@govagent/shared";
import { SSM_PARAMS } from "../services/api/src/lib/config.js";
import { run } from "./lib/cli.js";
import { routerEnv } from "./lib/router-env.js";
import { readSitesFile } from "./lib/sites.js";
import { awsRegion } from "./lib/stack.js";

async function geminiKey(): Promise<string> {
  const region = awsRegion();
  const ssm = new SSMClient({ region });
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: SSM_PARAMS.geminiApiKey, WithDecryption: true }));
    const key = res.Parameter?.Value?.trim();
    if (!key) throw new Error("empty value");
    return key;
  } catch (err) {
    throw new Error(
      `Could not read ${SSM_PARAMS.geminiApiKey} from SSM in ${region} (${(err as Error).name}). ` +
        "Create it in the console: Systems Manager > Parameter Store > Create parameter, type SecureString.",
    );
  }
}

/** Confirms the model id exists for this key, listing the usable models if not. */
async function checkGeminiModel(apiKey: string, modelId: string): Promise<void> {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelId}`, {
    headers: { "x-goog-api-key": apiKey },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.ok) {
    const m = (await res.json()) as { name?: string; inputTokenLimit?: number; outputTokenLimit?: number };
    console.log(`model ok: ${m.name} (input limit ${m.inputTokenLimit}, output limit ${m.outputTokenLimit})`);
    return;
  }
  const list = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", {
    headers: { "x-goog-api-key": apiKey },
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await list.json().catch(() => ({}))) as {
    models?: Array<{ name: string; supportedGenerationMethods?: string[] }>;
    error?: { message?: string };
  };
  const names = (body.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""));
  throw new Error(
    `Model "${modelId}" not available (HTTP ${res.status}). ` +
      (names.length ? `generateContent models for this key: ${names.join(", ")}` : `List failed: ${body.error?.message ?? list.status}`),
  );
}

const DUMMY_PROFILE = { full_name: "Test User", mobile: "9000000000", state: "State X", district: "A" };

async function main(): Promise<void> {
  const userText = process.argv.slice(2).join(" ").trim() || "my electricity bill is wrong";
  const config = routerLlmConfigFromEnv(routerEnv());
  const { fallbackModelId } = config;
  console.log(`provider: ${config.provider}, model: ${config.modelId}, fallback: ${fallbackModelId ?? "none"}`);

  if (config.provider === "gemini") {
    config.apiKey = await geminiKey();
    // The fallback is only called when the first model is overloaded: check its id now, not then.
    for (const modelId of [config.modelId, ...(fallbackModelId ? [fallbackModelId] : [])]) {
      await checkGeminiModel(config.apiKey, modelId);
    }
  }
  const client = createLlmClient(config, (err) =>
    console.log(`${config.modelId} failed (${(err as Error).message}); the answer below is from ${fallbackModelId}`),
  );

  const input = buildPlanningInput({
    conversation: [{ role: "user", text: userText }],
    sites: await readSitesFile(),
    profile: DUMMY_PROFILE,
    languageHint: detectLanguage([userText]),
  });

  const started = Date.now();
  const result = await callJson(client, { system: PLANNING_SYSTEM_PROMPT, input, schema: PlanningOutputSchema });
  console.log(`user: ${userText}`);
  console.log(`attempts: ${result.attempts}, time: ${Date.now() - started} ms, usage: ${JSON.stringify(result.usage)}`);
  console.log(JSON.stringify(result.data, null, 2));
}

run("llm:smoke", main);
