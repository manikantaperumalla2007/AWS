// Environment variables set by the CDK stack (infra/lib/govagent-stack.ts).
// Names are the contract between infra and the Lambdas: change both together.

export const ENV = {
  TABLE_USERS: "TABLE_USERS",
  TABLE_CONVERSATIONS: "TABLE_CONVERSATIONS",
  TABLE_MESSAGES: "TABLE_MESSAGES",
  TABLE_JOBS: "TABLE_JOBS",
  TABLE_JOB_EVENTS: "TABLE_JOB_EVENTS",
  TABLE_SITES: "TABLE_SITES",
  OUTBOUND_QUEUE_URL: "OUTBOUND_QUEUE_URL",
  SCREENSHOT_BUCKET: "SCREENSHOT_BUCKET",
  PROCESS_FUNCTION_NAME: "PROCESS_FUNCTION_NAME",
  API_KEY_PARAM: "API_KEY_PARAM",
  ROUTER_PROVIDER: "ROUTER_PROVIDER",
  ROUTER_MODEL_ID: "ROUTER_MODEL_ID",
  ROUTER_THINKING_LEVEL: "ROUTER_THINKING_LEVEL",
  ROUTER_FALLBACK_MODEL_ID: "ROUTER_FALLBACK_MODEL_ID",
  ROUTER_FALLBACK_THINKING_LEVEL: "ROUTER_FALLBACK_THINKING_LEVEL",
  GEMINI_API_KEY_PARAM: "GEMINI_API_KEY_PARAM",
} as const;

export type EnvName = (typeof ENV)[keyof typeof ENV];

/** Fixed SSM parameter names (Section 2, Phase 2). */
export const SSM_PARAMS = {
  apiKey: "/govagent/api-key",
  instinctJid: "/govagent/instinct-jid",
  routerModelId: "/govagent/router-model-id",
  routerProvider: "/govagent/router-provider",
  geminiApiKey: "/govagent/gemini-api-key",
  /** Phone number the WhatsApp bridge links to (pairing code), written by scripts/deploy-bridge.sh. */
  bridgePhone: "/govagent/bridge-phone",
} as const;

export function requireEnv(name: EnvName, env: Record<string, string | undefined> = process.env): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}

export function optionalEnv(name: EnvName, env: Record<string, string | undefined> = process.env): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

export interface TableNames {
  users: string;
  conversations: string;
  messages: string;
  jobs: string;
  jobEvents: string;
  sites: string;
}

export function tableNamesFromEnv(env: Record<string, string | undefined> = process.env): TableNames {
  return {
    users: requireEnv(ENV.TABLE_USERS, env),
    conversations: requireEnv(ENV.TABLE_CONVERSATIONS, env),
    messages: requireEnv(ENV.TABLE_MESSAGES, env),
    jobs: requireEnv(ENV.TABLE_JOBS, env),
    jobEvents: requireEnv(ENV.TABLE_JOB_EVENTS, env),
    sites: requireEnv(ENV.TABLE_SITES, env),
  };
}
