// Only the env-override paths: nothing here may reach AWS.
import { afterEach, describe, expect, it, vi } from "vitest";
import { STACK_OUTPUT_KEYS, awsRegion, envNameFor, getApiKey, requireOutputs } from "../lib/stack.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("envNameFor", () => {
  it("turns output ids into GOVAGENT_* names", () => {
    expect(envNameFor("ApiUrl")).toBe("GOVAGENT_API_URL");
    expect(envNameFor("JobEventsTableName")).toBe("GOVAGENT_JOB_EVENTS_TABLE_NAME");
    expect(envNameFor("ScreenshotBucketName")).toBe("GOVAGENT_SCREENSHOT_BUCKET_NAME");
    expect(new Set(STACK_OUTPUT_KEYS.map(envNameFor)).size).toBe(STACK_OUTPUT_KEYS.length);
  });
});

describe("awsRegion", () => {
  it("prefers GOVAGENT_REGION, then AWS_REGION, then AWS_DEFAULT_REGION, else ap-south-1", () => {
    expect(awsRegion({ GOVAGENT_REGION: "a", AWS_REGION: "b", AWS_DEFAULT_REGION: "c" })).toBe("a");
    expect(awsRegion({ AWS_REGION: "b", AWS_DEFAULT_REGION: "c" })).toBe("b");
    expect(awsRegion({ AWS_DEFAULT_REGION: "c" })).toBe("c");
    expect(awsRegion({})).toBe("ap-south-1");
  });
});

describe("requireOutputs", () => {
  it("uses the env overrides without calling CloudFormation when they cover every key", async () => {
    vi.stubEnv("GOVAGENT_API_URL", "https://api.example.com/");
    vi.stubEnv("GOVAGENT_OUTBOUND_QUEUE_URL", " https://sqs.example.com/q.fifo ");
    expect(await requireOutputs("ApiUrl", "OutboundQueueUrl")).toEqual({
      ApiUrl: "https://api.example.com/",
      OutboundQueueUrl: "https://sqs.example.com/q.fifo",
    });
  });
});

describe("getApiKey", () => {
  it("uses GOVAGENT_API_KEY when set", async () => {
    vi.stubEnv("GOVAGENT_API_KEY", "test-key");
    expect(await getApiKey()).toBe("test-key");
  });
});
