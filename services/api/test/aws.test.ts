import { InvokeCommand, type LambdaClient } from "@aws-sdk/client-lambda";
import { S3Client } from "@aws-sdk/client-s3";
import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { GetParameterCommand } from "@aws-sdk/client-ssm";
import { BedrockLlmClient, GeminiLlmClient, type OutboundMessage } from "@govagent/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LambdaProcessInvoker,
  S3Presigner,
  SqsOutboundQueue,
  createDynamoStore,
  createEngineDeps,
  createRouterLlmFactory,
  getSecureParameter,
  jsonLogger,
  systemClock,
} from "../src/lib/aws.js";
import { DynamoStore } from "../src/lib/store-dynamo.js";

// SSM is created inside aws.ts; replace only the client class, keep the real commands.
const ssmSend = vi.hoisted(() => vi.fn());
vi.mock("@aws-sdk/client-ssm", async (importOriginal) => {
  const real = await importOriginal<typeof import("@aws-sdk/client-ssm")>();
  return { ...real, SSMClient: class { send = ssmSend; } };
});

function fakeClient<T>() {
  const send = vi.fn(async (_cmd: unknown) => ({}));
  return { client: { send } as unknown as T, send };
}

beforeEach(() => {
  ssmSend.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SqsOutboundQueue", () => {
  const message: OutboundMessage = {
    v: 1,
    jobId: "J7K2Q9",
    kind: "REPLY",
    text: "confirm",
    createdAt: "2026-11-29T10:00:00.000Z",
  };

  it("sends to the FIFO queue with group 'instinct' and a unique dedup id per message", async () => {
    const { client, send } = fakeClient<SQSClient>();
    const queue = new SqsOutboundQueue("https://sqs/q.fifo", client);
    await queue.send(message);
    await queue.send(message);

    const inputs = send.mock.calls.map(([cmd]) => {
      expect(cmd).toBeInstanceOf(SendMessageCommand);
      return (cmd as SendMessageCommand).input;
    });
    expect(inputs[0]).toMatchObject({ QueueUrl: "https://sqs/q.fifo", MessageGroupId: "instinct" });
    expect(JSON.parse(inputs[0]!.MessageBody!)).toEqual(message);
    expect(inputs[0]!.MessageDeduplicationId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/); // ulid
    expect(inputs[1]!.MessageDeduplicationId).not.toBe(inputs[0]!.MessageDeduplicationId);
  });

  it("rejects an invalid message without sending it", async () => {
    const { client, send } = fakeClient<SQSClient>();
    const queue = new SqsOutboundQueue("https://sqs/q.fifo", client);
    await expect(queue.send({ ...message, text: "" })).rejects.toThrow();
    await expect(queue.send({ ...message, kind: "PAY" } as unknown as OutboundMessage)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("LambdaProcessInvoker", () => {
  it("invokes asynchronously with the event as JSON payload", async () => {
    const { client, send } = fakeClient<LambdaClient>();
    await new LambdaProcessInvoker("govagent-process", client).invoke({ conversationId: "c1", messageSk: "s1" });
    const cmd = send.mock.calls[0]![0] as InvokeCommand;
    expect(cmd).toBeInstanceOf(InvokeCommand);
    expect(cmd.input).toMatchObject({ FunctionName: "govagent-process", InvocationType: "Event" });
    expect(JSON.parse(new TextDecoder().decode(cmd.input.Payload as Uint8Array))).toEqual({
      conversationId: "c1",
      messageSk: "s1",
    });
  });
});

describe("S3Presigner", () => {
  // Presigning is local; fake credentials are enough and nothing is sent.
  const s3 = new S3Client({ region: "ap-south-1", credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "fake" } });

  it("signs a GET for the key, valid 1 hour by default", async () => {
    const url = new URL(await new S3Presigner("shots-bucket", s3).url("jobs/J1/01ABC.png"));
    expect(url.hostname).toContain("shots-bucket");
    expect(url.pathname).toBe("/jobs/J1/01ABC.png");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(url.searchParams.get("X-Amz-Signature")).toBeTruthy();
  });

  it("uses a custom expiry", async () => {
    const url = new URL(await new S3Presigner("shots-bucket", s3, 60).url("jobs/J1/x.jpg"));
    expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
  });
});

describe("getSecureParameter", () => {
  it("reads with decryption and caches per container until the TTL passes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-29T10:00:00Z"));
    ssmSend.mockResolvedValue({ Parameter: { Value: "v1" } });

    expect(await getSecureParameter("/p/cache")).toBe("v1");
    const cmd = ssmSend.mock.calls[0]![0] as GetParameterCommand;
    expect(cmd).toBeInstanceOf(GetParameterCommand);
    expect(cmd.input).toEqual({ Name: "/p/cache", WithDecryption: true });

    vi.setSystemTime(new Date("2026-11-29T10:04:59Z"));
    expect(await getSecureParameter("/p/cache")).toBe("v1");
    expect(ssmSend).toHaveBeenCalledTimes(1);

    ssmSend.mockResolvedValue({ Parameter: { Value: "v2" } });
    vi.setSystemTime(new Date("2026-11-29T10:05:01Z"));
    expect(await getSecureParameter("/p/cache")).toBe("v2");
    expect(ssmSend).toHaveBeenCalledTimes(2);
  });

  it("honours a custom TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-29T10:00:00Z"));
    ssmSend.mockResolvedValue({ Parameter: { Value: "v" } });
    await getSecureParameter("/p/ttl", 1000);
    vi.setSystemTime(new Date("2026-11-29T10:00:02Z"));
    await getSecureParameter("/p/ttl", 1000);
    expect(ssmSend).toHaveBeenCalledTimes(2);
  });

  it("shares one request between concurrent callers", async () => {
    ssmSend.mockResolvedValue({ Parameter: { Value: "v" } });
    const [a, b] = await Promise.all([getSecureParameter("/p/concurrent"), getSecureParameter("/p/concurrent")]);
    expect([a, b]).toEqual(["v", "v"]);
    expect(ssmSend).toHaveBeenCalledTimes(1);
  });

  it("does not cache failures or empty values", async () => {
    ssmSend.mockRejectedValueOnce(new Error("ParameterNotFound"));
    await expect(getSecureParameter("/p/fail")).rejects.toThrow("ParameterNotFound");
    ssmSend.mockResolvedValueOnce({ Parameter: {} });
    await expect(getSecureParameter("/p/fail")).rejects.toThrow("SSM parameter /p/fail has no value");
    ssmSend.mockResolvedValueOnce({ Parameter: { Value: "ok" } });
    expect(await getSecureParameter("/p/fail")).toBe("ok");
    expect(ssmSend).toHaveBeenCalledTimes(3);
  });
});

describe("createRouterLlmFactory", () => {
  it("builds a Gemini client with the key from the default SSM parameter, once", async () => {
    ssmSend.mockResolvedValue({ Parameter: { Value: "gemini-test-key" } });
    const llm = createRouterLlmFactory({
      ROUTER_PROVIDER: "gemini",
      ROUTER_MODEL_ID: "gemini-3.8-flash",
      ROUTER_THINKING_LEVEL: "LOW",
    });
    const client = await llm();
    expect(client).toBeInstanceOf(GeminiLlmClient);
    expect(client.modelId).toBe("gemini-3.8-flash");
    expect((client as GeminiLlmClient).buildBody({ system: "s", messages: [], temperature: 0, maxTokens: 1 })).toMatchObject({
      generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } },
    });
    expect(await llm()).toBe(client);
    expect(ssmSend).toHaveBeenCalledTimes(1);
    expect((ssmSend.mock.calls[0]![0] as GetParameterCommand).input).toEqual({
      Name: "/govagent/gemini-api-key",
      WithDecryption: true,
    });
  });

  it("reads the key parameter name from GEMINI_API_KEY_PARAM", async () => {
    ssmSend.mockResolvedValue({ Parameter: { Value: "k" } });
    await createRouterLlmFactory({
      ROUTER_PROVIDER: "gemini",
      ROUTER_MODEL_ID: "gemini-3.8-flash",
      GEMINI_API_KEY_PARAM: "/custom/gemini",
    })();
    expect((ssmSend.mock.calls[0]![0] as GetParameterCommand).input.Name).toBe("/custom/gemini");
  });

  it("builds a Bedrock client without touching SSM", async () => {
    const client = await createRouterLlmFactory({
      ROUTER_PROVIDER: "bedrock",
      ROUTER_MODEL_ID: "in.anthropic.claude-sonnet-5",
      AWS_REGION: "ap-south-1",
    })();
    expect(client).toBeInstanceOf(BedrockLlmClient);
    expect(client.modelId).toBe("in.anthropic.claude-sonnet-5");
    expect(ssmSend).not.toHaveBeenCalled();
  });

  it("retries a failed build on the next call", async () => {
    ssmSend.mockRejectedValueOnce(new Error("AccessDenied"));
    ssmSend.mockResolvedValueOnce({ Parameter: { Value: "k" } });
    const llm = createRouterLlmFactory({
      ROUTER_PROVIDER: "gemini",
      ROUTER_MODEL_ID: "gemini-3.8-flash",
      GEMINI_API_KEY_PARAM: "/p/llm-retry",
    });
    await expect(llm()).rejects.toThrow("AccessDenied");
    expect(await llm()).toBeInstanceOf(GeminiLlmClient);
  });

  it("rejects a bad config when called, not when created", async () => {
    const llm = createRouterLlmFactory({ ROUTER_PROVIDER: "openai", ROUTER_MODEL_ID: "x" });
    await expect(llm()).rejects.toThrow("ROUTER_PROVIDER");
  });
});

describe("jsonLogger", () => {
  const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map(([line]) => JSON.parse(line as string));

  it("writes one JSON line per call with level, msg and data", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    jsonLogger.info("job started", { jobId: "J1", usage: { inputTokens: 10 } });
    jsonLogger.warn("odd");
    jsonLogger.error("failed", { err: new TypeError("boom") });

    expect(log.mock.calls[0]![0]).not.toContain("\n");
    expect(lines(log)).toEqual([{ level: "info", msg: "job started", data: { jobId: "J1", usage: { inputTokens: 10 } } }]);
    expect(lines(warn)).toEqual([{ level: "warn", msg: "odd" }]);
    expect(lines(error)).toEqual([{ level: "error", msg: "failed", data: { err: { name: "TypeError", message: "boom" } } }]);
  });

  it("never prints secrets, message text or profile values, however deeply nested", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    jsonLogger.info("careless call", {
      apiKey: "sk-123",
      nested: { "x-api-key": "k-456", accessToken: "t-789", password: "p", text: "OTP: 4821", kind: "OTP" },
      outbound: [{ text: "DETAILS: mobile: 9876543210", filledText: "x" }],
      profile: { mobile: "9876543210" },
      otp: "112233",
      captchaText: "AB12",
    });
    const printed = String(log.mock.calls[0]![0]);
    for (const secret of ["sk-123", "k-456", "t-789", "4821", "9876543210", "112233", "AB12"]) {
      expect(printed).not.toContain(secret);
    }
    expect(JSON.parse(printed).data.nested).toMatchObject({ kind: "OTP", text: "[redacted]" });
  });

  it("survives unserializable data", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const loop: Record<string, unknown> = {};
    loop["self"] = loop;
    jsonLogger.info("loop", { loop, big: 1n });
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({ level: "info", msg: "loop", data: "[unserializable]" });
  });
});

describe("wiring", () => {
  const env = {
    TABLE_USERS: "u",
    TABLE_CONVERSATIONS: "c",
    TABLE_MESSAGES: "m",
    TABLE_JOBS: "j",
    TABLE_JOB_EVENTS: "e",
    TABLE_SITES: "s",
    OUTBOUND_QUEUE_URL: "https://sqs/q.fifo",
    ROUTER_PROVIDER: "gemini",
    ROUTER_MODEL_ID: "gemini-3.8-flash",
  };

  it("systemClock returns the current time", () => {
    const before = Date.now();
    const now = systemClock.now().getTime();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });

  it("createEngineDeps builds every dependency from env without calling AWS", () => {
    const deps = createEngineDeps(env);
    expect(deps.store).toBeInstanceOf(DynamoStore);
    expect(deps.outbound).toBeInstanceOf(SqsOutboundQueue);
    expect(deps.llm).toBeTypeOf("function");
    expect(deps.clock).toBe(systemClock);
    expect(deps.log).toBe(jsonLogger);
    expect(ssmSend).not.toHaveBeenCalled();
  });

  it("fails fast on missing env", () => {
    expect(() => createEngineDeps({ ...env, OUTBOUND_QUEUE_URL: "" })).toThrow("OUTBOUND_QUEUE_URL");
    expect(() => createDynamoStore({ ...env, TABLE_JOBS: undefined })).toThrow("TABLE_JOBS");
  });
});
