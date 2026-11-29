// SIMULATOR: stands in for Instinct + the WhatsApp bridge so the whole backend
// can be tested before WhatsApp is linked. A test tool, not part of the product.
//
//   npm run fake-instinct -- --scenario otp
//   npm run fake-instinct -- --scenario lookup --once --timeout 600
//   npm run fake-instinct -- --scenario timeout --late --late-delay 20
//
// Scenarios: lookup | otp | choice | fail | captcha | timeout (scripts/lib/scenarios.ts).
// --late (timeout only): after the backend's STOP, a DONE and a screenshot still
// arrive --late-delay seconds later, to exercise the late-message paths.
// Long-polls govagent-outbound.fifo exactly like the bridge and answers into
// govagent-inbound.fifo with bridge-shaped InboundMessages; screenshots are
// generated PNGs uploaded to the screenshot bucket.
//
// NEVER run it while the real bridge is running: both would consume the same
// outbound queue and each would get some of the messages.
//
// Outbound texts hold filled profile values, so only kind, job id and length
// are printed, never the text itself.

import { randomInt } from "node:crypto";
import { parseArgs } from "node:util";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
  type Message,
} from "@aws-sdk/client-sqs";
import {
  InboundMessageSchema,
  OutboundMessageSchema,
  QUEUE_GROUP_ID,
  screenshotKey,
  toDedupId,
  type InboundMessage,
  type OutboundMessage,
} from "@govagent/shared";
import { ulid } from "ulid";
import { loadLocalEnv } from "./lib/env-file.js";
import { formatClock } from "./lib/format.js";
import { simulatedScreenshot } from "./lib/png.js";
import {
  SCENARIOS,
  initialState,
  isFinished,
  react,
  type ScenarioName,
  type SimReaction,
  type SimState,
  type SimStep,
} from "./lib/scenarios.js";
import { awsRegion, requireOutputs } from "./lib/stack.js";

const LONG_POLL_S = 20;
const VISIBILITY_S = 120;
/** --once: after the job ends, keep answering follow-ups (retry, "get the reference") this long. */
const LINGER_MS = 45_000;
const DEFAULT_LATE_DELAY_S = 20;

const log = (msg: string) => console.log(`SIMULATOR ${formatClock(new Date().toISOString())}  ${msg}`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** "NEED_INPUT[OTP]" / "DONE" / "STATUS": what a reply is, without its content. */
const prefixOf = (text: string) => /^[A-Z_]+(?:\[[A-Z_]+\])?/.exec(text)?.[0] ?? "text";

class Simulator {
  private readonly states = new Map<string, SimState>();

  constructor(
    private readonly scenario: ScenarioName,
    private readonly late: boolean,
    private readonly sqs: SQSClient,
    private readonly s3: S3Client,
    private readonly q: { OutboundQueueUrl: string; InboundQueueUrl: string; ScreenshotBucketName: string },
  ) {}

  async receive(waitS: number): Promise<Message | null> {
    const res = await this.sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: this.q.OutboundQueueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: Math.max(1, Math.min(LONG_POLL_S, waitS)),
        VisibilityTimeout: VISIBILITY_S,
      }),
    );
    return res.Messages?.[0] ?? null;
  }

  async delete(m: Message): Promise<void> {
    await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.q.OutboundQueueUrl, ReceiptHandle: m.ReceiptHandle }));
  }

  /** Puts a message straight back on the queue for whoever reads it next. */
  async release(m: Message): Promise<void> {
    await this.sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.q.OutboundQueueUrl,
        ReceiptHandle: m.ReceiptHandle,
        VisibilityTimeout: 0,
      }),
    );
  }

  finished(jobId: string): boolean {
    const state = this.states.get(jobId);
    return state !== undefined && isFinished(state);
  }

  /** Runs the scenario for one backend message and sends its replies, 1-3 s apart. Late replies are left to sendLate. */
  async handle(msg: OutboundMessage): Promise<SimReaction> {
    const state = this.states.get(msg.jobId) ?? initialState(this.scenario, { late: this.late });
    if (state.phase === "await_task" && msg.kind !== "TASK" && msg.kind !== "STOP") {
      log(`no task seen for job ${msg.jobId} (simulator restarted?): not answering`);
    }
    const reaction = react(state, msg, { referenceId: () => `SIM-${ulid().slice(-6)}` });
    await this.sendSteps(msg.jobId, reaction.steps);
    this.states.set(msg.jobId, reaction.state);
    return reaction;
  }

  /** Replies that arrive after the backend has let go of the job (--late). Nothing else is read meanwhile. */
  async sendLate(jobId: string, steps: SimStep[], delayMs: number): Promise<void> {
    log(`job ${jobId}: sending a late DONE and screenshot in ${delayMs / 1000} s`);
    await sleep(delayMs);
    await this.sendSteps(jobId, steps);
  }

  private async sendSteps(jobId: string, steps: SimStep[]): Promise<void> {
    for (const step of steps) {
      await sleep(randomInt(1000, 3001));
      await this.send(jobId, step);
    }
  }

  private async send(jobId: string, step: SimStep): Promise<void> {
    let image: InboundMessage["image"] = null;
    if (step.type === "image") {
      const key = screenshotKey(jobId, ulid(), "image/png");
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.q.ScreenshotBucketName,
          Key: key,
          Body: simulatedScreenshot(step.label),
          ContentType: "image/png",
        }),
      );
      image = { s3Key: key, mimeType: "image/png" };
    }
    const waMessageId = `sim-${ulid()}`;
    const inbound = InboundMessageSchema.parse({
      v: 1,
      waMessageId,
      from: "simulator",
      receivedAt: new Date().toISOString(),
      text: step.type === "text" ? step.text : "",
      image,
    });
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: this.q.InboundQueueUrl,
        MessageBody: JSON.stringify(inbound),
        MessageGroupId: QUEUE_GROUP_ID,
        MessageDeduplicationId: toDedupId(waMessageId),
      }),
    );
    log(
      step.type === "image"
        ? `sent image "${step.label}" for job ${jobId} (${image!.s3Key})`
        : `sent ${prefixOf(step.text)} for job ${jobId} (${step.text.length} chars)`,
    );
  }
}

function parseOutbound(body: string | undefined): OutboundMessage | null {
  try {
    const parsed = OutboundMessageSchema.safeParse(JSON.parse(body ?? ""));
    return parsed.success ? parsed.data : null;
  } catch {
    return null; // not JSON
  }
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      scenario: { type: "string", default: "lookup" },
      once: { type: "boolean", default: false },
      timeout: { type: "string" },
      late: { type: "boolean", default: false },
      "late-delay": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const usage =
    `Usage: npm run fake-instinct -- [--scenario ${SCENARIOS.join("|")}] [--once] [--timeout <seconds>]\n` +
    `       [--late [--late-delay <seconds>]]   timeout scenario: a DONE + screenshot arrive after the STOP (default ${DEFAULT_LATE_DELAY_S} s)`;
  if (values.help) {
    console.log(usage);
    process.exit(0);
  }
  if (!(SCENARIOS as readonly string[]).includes(values.scenario)) throw new Error(`Unknown scenario "${values.scenario}". ${usage}`);
  const timeoutS = values.timeout === undefined ? null : Number(values.timeout);
  if (timeoutS !== null && (!Number.isFinite(timeoutS) || timeoutS <= 0)) throw new Error("--timeout needs a positive number of seconds");
  if (values.late && values.scenario !== "timeout") throw new Error(`--late only applies to --scenario timeout. ${usage}`);
  if (values["late-delay"] !== undefined && !values.late) throw new Error(`--late-delay needs --late. ${usage}`);
  const lateDelayS = values["late-delay"] === undefined ? DEFAULT_LATE_DELAY_S : Number(values["late-delay"]);
  if (!Number.isFinite(lateDelayS) || lateDelayS < 0) throw new Error("--late-delay needs a number of seconds");
  return { scenario: values.scenario as ScenarioName, once: values.once, timeoutS, late: values.late, lateDelayS };
}

async function main(): Promise<number> {
  const opts = parseOptions();
  log(`fake Instinct + WhatsApp bridge, scenario "${opts.scenario}"${opts.late ? `, late DONE ${opts.lateDelayS} s after a STOP` : ""}${opts.once ? ", one job" : ""}`);
  log("WARNING: never run this while the real WhatsApp bridge is running (both read govagent-outbound.fifo). Stop the bridge first.");

  await loadLocalEnv();
  const q = await requireOutputs("OutboundQueueUrl", "InboundQueueUrl", "ScreenshotBucketName");
  const region = awsRegion();
  const sim = new Simulator(opts.scenario, opts.late, new SQSClient({ region }), new S3Client({ region }), q);
  log(`listening on ${q.OutboundQueueUrl}`);

  const deadline = opts.timeoutS === null ? Infinity : Date.now() + opts.timeoutS * 1000;
  let jobId: string | null = null; // --once: the job being handled
  let lingerUntil = Infinity;

  for (;;) {
    const stopAt = Math.min(deadline, lingerUntil);
    if (Date.now() >= stopAt) break;
    const m = await sim.receive(Math.ceil((stopAt - Date.now()) / 1000));
    if (!m) continue;

    const msg = parseOutbound(m.Body);
    if (!msg) {
      log(`invalid outbound message (${(m.Body ?? "").length} chars): deleted`);
      await sim.delete(m);
      continue;
    }
    log(`received ${msg.kind} for job ${msg.jobId} (${msg.text.length} chars)`);

    if (opts.once && jobId && msg.jobId !== jobId && sim.finished(jobId)) {
      await sim.release(m);
      log(`job ${jobId} is finished; left job ${msg.jobId}'s message in the queue`);
      break;
    }
    if (opts.once && !jobId && msg.kind === "TASK") jobId = msg.jobId;

    const { state, late } = await sim.handle(msg);
    await sim.delete(m);
    // After the delete: a long delay must not let the message become visible again.
    if (late.length > 0) await sim.sendLate(msg.jobId, late, opts.lateDelayS * 1000);
    if (opts.once && msg.jobId === jobId && isFinished(state)) {
      lingerUntil = state.phase === "stopped" ? Date.now() : Date.now() + LINGER_MS;
      if (state.phase === "finished") log(`job ${jobId} finished; answering follow-ups for ${LINGER_MS / 1000} s`);
    }
  }

  if (opts.once) {
    const done = jobId !== null && sim.finished(jobId);
    log(done ? `job ${jobId} handled, exiting` : `timed out before ${jobId ? `job ${jobId} finished` : "any task arrived"}`);
    return done ? 0 : 1;
  }
  log("timeout reached, exiting");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`SIMULATOR error: ${(err as Error).message}`);
    process.exit(1);
  },
);
