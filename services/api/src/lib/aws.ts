// AWS adapters for the ports in ports.ts, plus the wiring Lambda handlers use
// to build EngineDeps. SDK clients pick up region and credentials from the
// Lambda environment; tests pass fake clients through the constructors.

import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  createLlmClient,
  LlmError,
  OutboundMessageSchema,
  QUEUE_GROUP_ID,
  routerLlmConfigFromEnv,
  type LlmClient,
  type OutboundMessage,
  type ProcessEvent,
} from "@govagent/shared";
import { ulid } from "ulid";
import { ENV, optionalEnv, requireEnv, SSM_PARAMS, tableNamesFromEnv } from "./config.js";
import type { Clock, EngineDeps, Logger, OutboundQueue, Presigner, ProcessInvoker } from "./ports.js";
import { DynamoStore } from "./store-dynamo.js";

type Env = Record<string, string | undefined>;

export function createDynamoStore(env: Env = process.env): DynamoStore {
  return new DynamoStore(tableNamesFromEnv(env));
}

/** govagent-outbound.fifo. Message text may hold profile values, so it is validated but never logged. */
export class SqsOutboundQueue implements OutboundQueue {
  constructor(
    private readonly queueUrl: string,
    private readonly client: SQSClient = new SQSClient({}),
  ) {}

  async send(message: OutboundMessage): Promise<void> {
    const body = OutboundMessageSchema.parse(message);
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(body),
        MessageGroupId: QUEUE_GROUP_ID,
        // Unique per message: content-based dedup would drop a second identical "confirm".
        MessageDeduplicationId: ulid(),
      }),
    );
  }
}

/** Fire-and-forget invoke of the process Lambda, so POST /messages returns in ~1 s. */
export class LambdaProcessInvoker implements ProcessInvoker {
  constructor(
    private readonly functionName: string,
    private readonly client: LambdaClient = new LambdaClient({}),
  ) {}

  async invoke(event: ProcessEvent): Promise<void> {
    await this.client.send(
      new InvokeCommand({
        FunctionName: this.functionName,
        InvocationType: "Event",
        Payload: new TextEncoder().encode(JSON.stringify(event)),
      }),
    );
  }
}

/** Presigned GET URLs for screenshots (Section 4: 1 hour). Signing is local, no request is made. */
export class S3Presigner implements Presigner {
  constructor(
    private readonly bucket: string,
    private readonly client: S3Client = new S3Client({}),
    private readonly expiresInSeconds = 3600,
  ) {}

  url(s3Key: string): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: s3Key }), {
      expiresIn: this.expiresInSeconds,
    });
  }
}

// --- SSM SecureString parameters ---

let ssm: SSMClient | undefined;
const parameterCache = new Map<string, { value: Promise<string>; expiresAt: number }>();

/**
 * Reads an SSM SecureString (decrypted), cached per container for ttlMs so
 * each invocation doesn't pay an SSM call. Concurrent callers share one
 * request; failures are not cached. The value is never logged.
 */
export function getSecureParameter(name: string, ttlMs = 300_000): Promise<string> {
  const cached = parameterCache.get(name);
  if (cached && Date.now() < cached.expiresAt) return cached.value;

  ssm ??= new SSMClient({});
  const value = ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true })).then((out) => {
    const v = out.Parameter?.Value;
    if (!v) throw new Error(`SSM parameter ${name} has no value`);
    return v;
  });
  parameterCache.set(name, { value, expiresAt: Date.now() + ttlMs });
  value.catch(() => {
    if (parameterCache.get(name)?.value === value) parameterCache.delete(name);
  });
  return value;
}

// --- router LLM ---

/**
 * Lazy router LLM client (EngineDeps.llm). Provider and model come from env
 * (ROUTER_PROVIDER, ROUTER_MODEL_ID, ROUTER_THINKING_LEVEL); the Gemini key
 * from SSM. The client is built once per container; a failed build is retried
 * on the next call.
 */
export function createRouterLlmFactory(env: Env = process.env): () => Promise<LlmClient> {
  let client: Promise<LlmClient> | undefined;

  const build = async (): Promise<LlmClient> => {
    const config = routerLlmConfigFromEnv(env);
    // Logged (without details that could hold data) so a model switch shows in CloudWatch.
    const onFallback = (err: unknown): void =>
      jsonLogger.warn("router model unavailable, using fallback", {
        primary: config.modelId,
        fallback: config.fallbackModelId,
        status: err instanceof LlmError ? err.details.status : undefined,
      });
    if (config.provider !== "gemini") return createLlmClient(config, onFallback);
    const keyParam = optionalEnv(ENV.GEMINI_API_KEY_PARAM, env) ?? SSM_PARAMS.geminiApiKey;
    return createLlmClient({ ...config, apiKey: await getSecureParameter(keyParam) }, onFallback);
  };

  return () => {
    client ??= build().catch((err: unknown) => {
      client = undefined;
      throw err;
    });
    return client;
  };
}

// --- logging and time ---

// Safety net for privacy rules (PRD Section 7): values under these keys are
// never printed, even if a caller passes them by mistake. Outbound text and
// filled messages hold profile values; keys/tokens are secrets.
const SECRET_KEY = /secret|password|passwd|api[-_]?key|authorization|credential|^(access|session|id)?[-_]?token$/i;
const PRIVATE_KEY = /^(text|filled(Text)?|body|profile|otp|captcha(Text)?)$/i;

function redact(key: string, value: unknown): unknown {
  if (key !== "" && value != null && (SECRET_KEY.test(key) || PRIVATE_KEY.test(key))) return "[redacted]";
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (typeof value === "bigint") return value.toString();
  return value;
}

function writeLine(level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>): void {
  let line: string;
  try {
    line = JSON.stringify({ level, msg, ...(data ? { data } : {}) }, redact);
  } catch {
    line = JSON.stringify({ level, msg, data: "[unserializable]" });
  }
  (level === "error" ? console.error : level === "warn" ? console.warn : console.log)(line);
}

/** One JSON line per call: { level, msg, data }. */
export const jsonLogger: Logger = {
  info: (msg, data) => writeLine("info", msg, data),
  warn: (msg, data) => writeLine("warn", msg, data),
  error: (msg, data) => writeLine("error", msg, data),
};

export const systemClock: Clock = { now: () => new Date() };

/** Engine dependencies for the process, inbound and sweeper Lambdas. */
export function createEngineDeps(env: Env = process.env): EngineDeps {
  return {
    store: createDynamoStore(env),
    outbound: new SqsOutboundQueue(requireEnv(ENV.OUTBOUND_QUEUE_URL, env)),
    llm: createRouterLlmFactory(env),
    clock: systemClock,
    log: jsonLogger,
  };
}
