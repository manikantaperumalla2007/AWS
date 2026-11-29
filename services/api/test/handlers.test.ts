import type { SQSEvent, ScheduledEvent } from "aws-lambda";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The engine and the AWS wiring are mocked: these tests cover what the
// handlers themselves do (validation, lazy deps, error propagation).
const mocks = vi.hoisted(() => {
  const deps = { marker: "fake-deps" };
  return {
    deps,
    engine: { handleUserMessage: vi.fn(), handleInstinctMessage: vi.fn(), sweep: vi.fn() },
    aws: {
      createEngineDeps: vi.fn(() => deps),
      jsonLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    },
  };
});
vi.mock("../src/engine/index.js", () => mocks.engine);
vi.mock("../src/lib/aws.js", () => mocks.aws);

const { engine, aws, deps } = mocks;

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules(); // fresh module state = a new Lambda container
});

const loadProcess = async () => (await import("../src/handlers/process.js")).handler;
const loadInbound = async () => (await import("../src/handlers/inbound.js")).handler;
const loadSweeper = async () => (await import("../src/handlers/sweeper.js")).handler;

/** Everything the handlers logged, as one string, to check no content leaked. */
const logged = () => JSON.stringify([aws.jsonLogger.info.mock.calls, aws.jsonLogger.warn.mock.calls, aws.jsonLogger.error.mock.calls]);

describe("process handler", () => {
  it("validates the event and passes it to handleUserMessage", async () => {
    const handler = await loadProcess();
    await handler({ conversationId: "c1", messageSk: "s1", extra: "dropped" });
    expect(engine.handleUserMessage).toHaveBeenCalledWith(deps, { conversationId: "c1", messageSk: "s1" });
  });

  it("creates deps once per container", async () => {
    const handler = await loadProcess();
    await handler({ conversationId: "c1", messageSk: "s1" });
    await handler({ conversationId: "c1", messageSk: "s2" });
    expect(aws.createEngineDeps).toHaveBeenCalledTimes(1);
    expect(engine.handleUserMessage).toHaveBeenCalledTimes(2);
  });

  it.each([[null], [{}], [{ conversationId: "c1" }], [{ conversationId: "", messageSk: "s1" }]])(
    "logs and drops an invalid event: %j",
    async (event) => {
      const handler = await loadProcess();
      await expect(handler(event)).resolves.toBeUndefined();
      expect(engine.handleUserMessage).not.toHaveBeenCalled();
      expect(aws.createEngineDeps).not.toHaveBeenCalled();
      expect(aws.jsonLogger.warn).toHaveBeenCalledWith("process: invalid event", expect.any(Object));
    },
  );

  it("does not log the invalid event's values", async () => {
    const handler = await loadProcess();
    await handler({ conversationId: 42, messageSk: "my consumer number is 123456789" });
    expect(logged()).not.toContain("123456789");
    expect(logged()).toContain("conversationId");
  });

  it("lets engine errors propagate", async () => {
    engine.handleUserMessage.mockRejectedValueOnce(new Error("dynamo down"));
    const handler = await loadProcess();
    await expect(handler({ conversationId: "c1", messageSk: "s1" })).rejects.toThrow("dynamo down");
  });
});

describe("inbound handler", () => {
  const sqs = (...bodies: string[]): SQSEvent =>
    ({ Records: bodies.map((body, i) => ({ messageId: `m${i}`, body })) }) as unknown as SQSEvent;

  const valid = {
    v: 1,
    waMessageId: "3EB0ABC",
    from: "919999999999@s.whatsapp.net",
    receivedAt: "2026-11-29T10:00:00.000Z",
    text: "STATUS: logging in",
  };

  it("parses the body and passes the validated message to handleInstinctMessage", async () => {
    const handler = await loadInbound();
    await handler(sqs(JSON.stringify(valid)));
    expect(engine.handleInstinctMessage).toHaveBeenCalledWith(deps, { ...valid, image: null });
  });

  it("creates deps once per container", async () => {
    const handler = await loadInbound();
    await handler(sqs(JSON.stringify(valid)));
    await handler(sqs(JSON.stringify({ ...valid, waMessageId: "3EB0DEF" })));
    expect(aws.createEngineDeps).toHaveBeenCalledTimes(1);
    expect(engine.handleInstinctMessage).toHaveBeenCalledTimes(2);
  });

  it("logs and drops a body that is not JSON, without its content", async () => {
    const handler = await loadInbound();
    await expect(handler(sqs("NEED_INPUT[OTP]: sent to XXXXXX4821"))).resolves.toBeUndefined();
    expect(engine.handleInstinctMessage).not.toHaveBeenCalled();
    expect(aws.jsonLogger.warn).toHaveBeenCalledWith("inbound: body is not JSON, dropped", { sqsMessageId: "m0" });
    expect(logged()).not.toContain("4821");
  });

  it.each([
    ["wrong version", { ...valid, v: 2 }],
    ["neither text nor image", { ...valid, text: "  " }],
    ["bad image key", { ...valid, image: { s3Key: "../etc/passwd", mimeType: "image/png" } }],
    ["not an object", "just a string"],
  ])("logs and drops an invalid message (%s) without its content", async (_name, body) => {
    const handler = await loadInbound();
    await expect(handler(sqs(JSON.stringify(body)))).resolves.toBeUndefined();
    expect(engine.handleInstinctMessage).not.toHaveBeenCalled();
    expect(aws.jsonLogger.warn).toHaveBeenCalledWith(
      "inbound: invalid message, dropped",
      expect.objectContaining({ sqsMessageId: "m0", issues: expect.any(Array) }),
    );
    expect(logged()).not.toContain("etc/passwd");
    expect(logged()).not.toContain("logging in");
    expect(logged()).not.toContain("just a string");
  });

  it("lets engine errors propagate so SQS redelivers", async () => {
    engine.handleInstinctMessage.mockRejectedValueOnce(new Error("throttled"));
    const handler = await loadInbound();
    await expect(handler(sqs(JSON.stringify(valid)))).rejects.toThrow("throttled");
  });
});

describe("sweeper handler", () => {
  const tick = { "detail-type": "Scheduled Event", source: "aws.events" } as unknown as ScheduledEvent;

  it("runs sweep with deps created once per container", async () => {
    const handler = await loadSweeper();
    await handler(tick);
    await handler(tick);
    expect(engine.sweep).toHaveBeenCalledTimes(2);
    expect(engine.sweep).toHaveBeenCalledWith(deps);
    expect(aws.createEngineDeps).toHaveBeenCalledTimes(1);
  });

  it("lets sweep errors propagate", async () => {
    engine.sweep.mockRejectedValueOnce(new Error("boom"));
    const handler = await loadSweeper();
    await expect(handler(tick)).rejects.toThrow("boom");
  });
});
