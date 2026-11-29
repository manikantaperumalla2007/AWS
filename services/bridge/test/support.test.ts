// AWS adapters (with stubbed send), the last-job file and the logger.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
import { SSMClient } from "@aws-sdk/client-ssm";
import { describe, expect, it, vi } from "vitest";
import { readParameter, s3ScreenshotStore, sqsInboundQueue, sqsOutboundQueue } from "../src/aws.js";
import { loadLastJob } from "../src/last-job.js";
import { crashInfo, createLog, errInfo, mask, scrub } from "../src/log.js";

const URL_OUT = "https://sqs.ap-south-1.amazonaws.com/1/govagent-outbound.fifo";
const URL_IN = "https://sqs.ap-south-1.amazonaws.com/1/govagent-inbound.fifo";

function stubbed<T extends { send: unknown }>(client: T, result: unknown) {
  return vi.spyOn(client as unknown as { send: (c: unknown, o?: unknown) => Promise<unknown> }, "send").mockResolvedValue(result);
}

describe("aws adapters", () => {
  it("long-polls one outbound message at a time", async () => {
    const sqs = new SQSClient({ region: "ap-south-1" });
    const send = stubbed(sqs, { Messages: [{ MessageId: "m1", Body: "{}", ReceiptHandle: "rh" }] });
    const signal = new AbortController().signal;
    expect(await sqsOutboundQueue(sqs, URL_OUT).receive(signal)).toEqual({ messageId: "m1", body: "{}", receiptHandle: "rh" });
    const [command, options] = send.mock.calls[0] ?? [];
    expect((command as { input: unknown }).input).toEqual({
      QueueUrl: URL_OUT,
      MaxNumberOfMessages: 1,
      WaitTimeSeconds: 20,
      VisibilityTimeout: 60,
    });
    expect(options).toEqual({ abortSignal: signal });

    send.mockResolvedValue({});
    expect(await sqsOutboundQueue(sqs, URL_OUT).receive()).toBeNull();
    await sqsOutboundQueue(sqs, URL_OUT).remove("rh");
    expect((send.mock.calls[2]?.[0] as { input: unknown }).input).toEqual({ QueueUrl: URL_OUT, ReceiptHandle: "rh" });
  });

  it("sends inbound messages to the FIFO group, deduplicated on the WhatsApp id", async () => {
    const sqs = new SQSClient({ region: "ap-south-1" });
    const send = stubbed(sqs, {});
    const message = {
      v: 1 as const,
      waMessageId: "3EB0 ABC",
      from: "919876543210@s.whatsapp.net",
      receivedAt: "2026-11-29T10:00:00.000Z",
      text: "STATUS: ok",
      image: null,
    };
    await sqsInboundQueue(sqs, URL_IN).send(message);
    expect((send.mock.calls[0]?.[0] as { input: unknown }).input).toEqual({
      QueueUrl: URL_IN,
      MessageBody: JSON.stringify(message),
      MessageGroupId: "instinct",
      MessageDeduplicationId: "3EB0_ABC",
    });
  });

  it("puts screenshots with their content type", async () => {
    const s3 = new S3Client({ region: "ap-south-1" });
    const send = stubbed(s3, {});
    await s3ScreenshotStore(s3, "bucket").put("jobs/J1/x.png", Buffer.from("p"), "image/png");
    expect((send.mock.calls[0]?.[0] as { input: unknown }).input).toEqual({
      Bucket: "bucket",
      Key: "jobs/J1/x.png",
      Body: Buffer.from("p"),
      ContentType: "image/png",
    });
  });

  it("reads SSM parameters, null when missing", async () => {
    const ssm = new SSMClient({ region: "ap-south-1" });
    const send = stubbed(ssm, { Parameter: { Value: "not-set" } });
    expect(await readParameter(ssm, "/govagent/instinct-jid")).toBe("not-set");
    send.mockRejectedValue(Object.assign(new Error("nope"), { name: "ParameterNotFound" }));
    expect(await readParameter(ssm, "/govagent/bridge-phone")).toBeNull();
    send.mockRejectedValue(Object.assign(new Error("denied"), { name: "AccessDeniedException" }));
    await expect(readParameter(ssm, "/govagent/bridge-phone")).rejects.toThrow("denied");
  });
});

describe("loadLastJob", () => {
  it("starts empty, saves the job id and reads it back after a restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-"));
    const file = join(dir, "last-job-id");
    const log = createLog(() => undefined);
    const first = await loadLastJob(file, log);
    expect(first.get()).toBeNull();
    first.set("J7K2Q9");
    expect(first.get()).toBe("J7K2Q9");
    await vi.waitFor(async () => expect(await readFile(file, "utf8")).toBe("J7K2Q9\n"));
    expect((await loadLastJob(file, log)).get()).toBe("J7K2Q9");
  });

  it("ignores a corrupt file and invalid ids", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-"));
    const file = join(dir, "last-job-id");
    await writeFile(file, "../../etc/passwd");
    const job = await loadLastJob(file, createLog(() => undefined));
    expect(job.get()).toBeNull();
    job.set("bad/id");
    expect(job.get()).toBeNull();
  });
});

describe("log helpers", () => {
  it("writes one line per entry", () => {
    const lines: string[] = [];
    const log = createLog((l) => lines.push(l));
    log.info("hello");
    log.warn("careful", { jobId: "J1" });
    log.error("bad", {});
    expect(lines).toEqual(["INFO hello", 'WARN careful {"jobId":"J1"}', "ERROR bad"]);
  });

  it("errInfo keeps name, code and Boom status only", () => {
    const boom = Object.assign(new Error("Connection Closed"), { output: { statusCode: 428 }, code: "E1", body: "secret" });
    expect(errInfo(boom)).toEqual({ error: "Error", message: "Connection Closed", status: 428, code: "E1" });
    expect(errInfo("x")).toEqual({ error: "x" });
  });

  it("mask shows the last 4 digits only", () => {
    expect(mask("919876543210@s.whatsapp.net")).toBe("…3210@s.whatsapp.net");
    expect(mask("919876543210")).toBe("…3210");
  });

  it("mask ignores the device suffix of a linked device's JID", () => {
    expect(mask("919876543210:12@s.whatsapp.net")).toBe("…3210@s.whatsapp.net");
    expect(mask("111222333444555:2@lid")).toBe("…4555@lid");
  });

  it("scrub hides JIDs and long numbers and leaves other text alone", () => {
    expect(scrub("no session for 919876543210:3@s.whatsapp.net or 111222333444555@lid")).toBe("no session for [jid] or [jid]");
    expect(scrub("group 120363000000000000@g.us, status@broadcast, 919876543210@c.us")).toBe("group [jid], [jid], [jid]");
    expect(scrub("call +91 9876543210 now")).toBe("call +91 [number] now");
    expect(scrub("Stream Errored (conflict), status 515 after 120000 ms")).toBe(
      "Stream Errored (conflict), status 515 after 120000 ms",
    );
  });

  it("errInfo hides JIDs and numbers that an error message names", () => {
    expect(errInfo(new Error("not-acceptable: 919876543210@s.whatsapp.net"))).toEqual({
      error: "Error",
      message: "not-acceptable: [jid]",
    });
    expect(errInfo("rejected by 919876543210")).toEqual({ error: "rejected by [number]" });
  });

  it("crashInfo adds code locations and nothing the error object carries", () => {
    const err = Object.assign(new Error("Unknown message type"), {
      data: { tag: "message", attrs: { from: "111222333444555@lid", notify: "Some Business" } },
    });
    const info = crashInfo(err);
    expect(info).toMatchObject({ error: "Error", message: "Unknown message type" });
    const stack = info.stack as string[];
    expect(stack.length).toBeGreaterThan(0);
    expect(stack.length).toBeLessThanOrEqual(5);
    expect(stack.every((frame) => frame.startsWith("at "))).toBe(true);
    expect(JSON.stringify(info)).not.toMatch(/111222333444555|Some Business/);
    expect(crashInfo("boom")).toEqual({ error: "boom", stack: [] });
  });
});
