// One real router call, to check the LLM provider works end to end.
//
//   npm run llm:smoke                       # Gemini stand-in (default here)
//   ROUTER_PROVIDER=bedrock ROUTER_MODEL_ID=in.anthropic.claude-sonnet-5 npm run llm:smoke
//   npm run llm:smoke -- "meri bijli ka bill galat aaya hai"
//
// The Gemini API key is read from SSM SecureString /govagent/gemini-api-key
// and never printed. Uses a dummy profile; only field NAMES reach the model.

import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  PLANNING_SYSTEM_PROMPT,
  PlanningOutputSchema,
  buildPlanningInput,
  detectLanguage,
  callJson,
  createLlmClient,
  routerLlmConfigFromEnv,
  type SiteEntry,
} from "@govagent/shared";

const GEMINI_KEY_PARAM = "/govagent/gemini-api-key";

const env = {
  ROUTER_PROVIDER: "gemini",
  ROUTER_MODEL_ID: "gemini-3.5-flash-lite",
  ROUTER_THINKING_LEVEL: "MINIMAL",
  ROUTER_FALLBACK_MODEL_ID: "gemini-3.1-flash-lite",
  AWS_REGION: process.env["AWS_DEFAULT_REGION"] ?? "ap-south-1",
  ...process.env,
};

async function geminiKey(region: string): Promise<string> {
  const ssm = new SSMClient({ region });
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: GEMINI_KEY_PARAM, WithDecryption: true }));
    const key = res.Parameter?.Value?.trim();
    if (!key) throw new Error("empty value");
    return key;
  } catch (err) {
    throw new Error(
      `Could not read ${GEMINI_KEY_PARAM} from SSM in ${region} (${(err as Error).name}). ` +
        "Create it in the console: Systems Manager > Parameter Store > Create parameter, type SecureString.",
    );
  }
}

/** Confirms the model id exists for this key, listing close matches if not. */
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

const SAMPLE_SITE: SiteEntry = {
  siteId: "elec_complaint_stateX_providerY",
  authority: "Provider Y (state electricity distribution company)",
  region: { state: "State X", districts: ["A", "B"] },
  task_types: ["COMPLAINT", "STATUS_CHECK"],
  start_url: "https://example.gov.in/complaint",
  steps: ["Open 'Consumer Services'", "Choose 'Register Complaint'", "Enter consumer number"],
  required_fields: ["full_name", "mobile", "consumer_number"],
  upload_limits: "JPG, 20-100 KB",
  notes: "OTP goes to registered mobile",
  worksFromInstinct: false,
};

const DUMMY_PROFILE = { full_name: "Test User", mobile: "9000000000", state: "State X", district: "A" };

async function main() {
  const userText = process.argv.slice(2).join(" ").trim() || "my electricity bill is wrong";
  const config = routerLlmConfigFromEnv(env);
  console.log(`provider: ${config.provider}, model: ${config.modelId}`);

  if (config.provider === "gemini") {
    config.apiKey = await geminiKey(config.region ?? "ap-south-1");
    await checkGeminiModel(config.apiKey, config.modelId);
  }
  const client = createLlmClient(config);

  const input = buildPlanningInput({
    conversation: [{ role: "user", text: userText }],
    sites: [SAMPLE_SITE],
    profile: DUMMY_PROFILE,
    languageHint: detectLanguage([userText]),
  });

  const started = Date.now();
  const result = await callJson(client, { system: PLANNING_SYSTEM_PROMPT, input, schema: PlanningOutputSchema });
  console.log(`user: ${userText}`);
  console.log(`attempts: ${result.attempts}, time: ${Date.now() - started} ms, usage: ${JSON.stringify(result.usage)}`);
  console.log(JSON.stringify(result.data, null, 2));
}

main().catch((err: unknown) => {
  console.error(`FAILED: ${(err as Error).message}`);
  process.exit(1);
});
