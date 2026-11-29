// Where the dev scripts find the deployed stack: CloudFormation outputs of
// GovAgentStack (read-only DescribeStacks), each overridable with an env var
// such as GOVAGENT_API_URL, and the API key from SSM. The API key is never
// printed or put in an error message.

import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { SSM_PARAMS } from "../../services/api/src/lib/config.js";

const STACK_NAME = "GovAgentStack";

/** Output ids of the CDK stack (infra/lib/govagent-stack.ts) that the scripts read. */
export const STACK_OUTPUT_KEYS = [
  "ApiUrl",
  "OutboundQueueUrl",
  "InboundQueueUrl",
  "ScreenshotBucketName",
  "UsersTableName",
  "ConversationsTableName",
  "MessagesTableName",
  "JobsTableName",
  "JobEventsTableName",
  "SitesTableName",
] as const;
type StackOutputKey = (typeof STACK_OUTPUT_KEYS)[number];
type StackOutputs = Partial<Record<StackOutputKey, string>>;

/** "ApiUrl" -> "GOVAGENT_API_URL", "JobEventsTableName" -> "GOVAGENT_JOB_EVENTS_TABLE_NAME". */
export function envNameFor(key: StackOutputKey): string {
  return `GOVAGENT_${key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()}`;
}

/** Region for every AWS call the scripts make. The JS SDK ignores AWS_DEFAULT_REGION, so read it here. */
export function awsRegion(env: NodeJS.ProcessEnv = process.env): string {
  return env["GOVAGENT_REGION"] || env["AWS_REGION"] || env["AWS_DEFAULT_REGION"] || "ap-south-1";
}

function outputsFromEnv(): StackOutputs {
  const out: StackOutputs = {};
  for (const key of STACK_OUTPUT_KEYS) {
    const v = process.env[envNameFor(key)]?.trim();
    if (v) out[key] = v;
  }
  return out;
}

async function outputsFromStack(): Promise<StackOutputs> {
  const cfn = new CloudFormationClient({ region: awsRegion() });
  let res;
  try {
    res = await cfn.send(new DescribeStacksCommand({ StackName: STACK_NAME }));
  } catch (err) {
    throw new Error(
      `Could not read stack ${STACK_NAME} in ${awsRegion()} (${(err as Error).name}: ${(err as Error).message}). ` +
        "Deploy it first, or set the GOVAGENT_* overrides (see docs/SCRIPTS.md).",
    );
  }
  const out: StackOutputs = {};
  for (const o of res.Stacks?.[0]?.Outputs ?? []) {
    if (o.OutputKey && o.OutputValue && (STACK_OUTPUT_KEYS as readonly string[]).includes(o.OutputKey)) {
      out[o.OutputKey as StackOutputKey] = o.OutputValue;
    }
  }
  return out;
}

/**
 * The named outputs: env overrides first, the stack for the rest. Fails with a
 * clear message if any is missing. CloudFormation is not called when the
 * overrides cover every key.
 */
export async function requireOutputs<K extends StackOutputKey>(...keys: K[]): Promise<Record<K, string>> {
  const fromEnv = outputsFromEnv();
  const all = keys.every((k) => fromEnv[k]) ? fromEnv : { ...(await outputsFromStack()), ...fromEnv };
  const missing = keys.filter((k) => !all[k]);
  if (missing.length > 0) {
    throw new Error(
      `Stack ${STACK_NAME} has no output ${missing.join(", ")}. Set ${missing.map(envNameFor).join(", ")} or redeploy.`,
    );
  }
  return Object.fromEntries(keys.map((k) => [k, all[k]!])) as Record<K, string>;
}

/** x-api-key value: GOVAGENT_API_KEY, else SSM SecureString /govagent/api-key. Never print it. */
export async function getApiKey(): Promise<string> {
  const fromEnv = process.env["GOVAGENT_API_KEY"]?.trim();
  if (fromEnv) return fromEnv;
  const ssm = new SSMClient({ region: awsRegion() });
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: SSM_PARAMS.apiKey, WithDecryption: true }));
    const value = res.Parameter?.Value?.trim();
    if (!value) throw new Error("empty value");
    return value;
  } catch (err) {
    throw new Error(
      `Could not read the API key from SSM ${SSM_PARAMS.apiKey} in ${awsRegion()} (${(err as Error).name}). ` +
        "Create it with: npm run create-api-key (or set GOVAGENT_API_KEY).",
    );
  }
}
