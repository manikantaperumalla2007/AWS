// inbound Lambda: one Instinct message (text, image, or image with caption).
// Images first (always saved to the active job), then each parsed event in
// order: logged, then routed by code (Section 5.2) or to the supervisor.
//
// Instinct text is masked (mask.ts) before it is logged, so details it echoes
// back never land in the job log or reach the LLM; code-handled templates use
// the unmasked text, which only the user sees.

import {
  ACTIVE_JOB_STATUSES,
  DoneResultSchema,
  LIMITS,
  extractLast4,
  extractPaymentDetails,
  nextStageToSend,
  parseInstinctMessage,
  renderExtraTemplate,
  renderUserTemplate,
  type InboundMessage,
  type JobEventRecord,
  type JobPending,
  type JobRecord,
  type Language,
  type ParsedEvent,
  type PaymentDetails,
} from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { UNASSIGNED_JOB_ID, ctxForJob, isActive, isoNow, sortKeyTime, type Ctx } from "./context.js";
import { endJob, sendToInstinct } from "./jobs.js";
import { maskDeep } from "./mask.js";
import { logEvent, sayToUser, sendStage, step } from "./say.js";
import { runSupervisor } from "./supervisor.js";

/** A screenshot this recent is the captcha Instinct is asking about. */
const CAPTCHA_IMAGE_MAX_AGE_MS = 2 * 60_000;
const CONSENT_QUOTE_MAX = 500;
/** Stands in for a missing payment reference while rendering, then its sentence is removed. */
const NO_REF = "__no_ref__";
const HELP_LIMIT_REPLY = "Please stop and reply FAILED: UNKNOWN with what you tried.";

type CodePendingType = Exclude<JobPending["type"], "ROUTER_QUESTION">;

export async function handleInstinctMessage(deps: EngineDeps, msg: InboundMessage): Promise<void> {
  const { store } = deps;
  const holder = await store.getLockHolder();
  const held = holder ? await store.getJob(holder) : null;
  if (!held || !isActive(held.status)) {
    await logEvent(deps, UNASSIGNED_JOB_ID, "system", "IGNORED", msg.text, {
      waMessageId: msg.waMessageId,
      s3Key: msg.image?.s3Key ?? null,
      lockHolder: holder,
    });
    deps.log.info("inbound: no active job, ignored", { waMessageId: msg.waMessageId, lockHolder: holder });
    return;
  }

  const { jobId } = held;
  const now = isoNow(deps);
  const running =
    held.status === "SENT"
      ? await store.updateJob(jobId, { status: "RUNNING", lastInstinctAt: now }, now, ["SENT"])
      : null;
  if (!running) await store.updateJob(jobId, { lastInstinctAt: now }, now);
  const ctx = await ctxForJob(deps, held);

  const image = msg.image;
  if (image) await step(deps, jobId, "inbound image", () => onImage(deps, ctx, jobId, msg.waMessageId, image));

  for (const event of parseInstinctMessage(msg.text)) {
    await step(deps, jobId, `inbound ${event.kind}`, () => onEvent(deps, ctx, jobId, event, msg.waMessageId));
  }
}

async function onImage(
  deps: EngineDeps,
  ctx: Ctx,
  jobId: string,
  waMessageId: string,
  image: { s3Key: string; mimeType: string },
): Promise<void> {
  const { store } = deps;
  const count = await store.addScreenshot(jobId, image.s3Key, isoNow(deps));
  await logEvent(deps, jobId, "instinct", "IMAGE", "Screenshot received", {
    s3Key: image.s3Key,
    mimeType: image.mimeType,
    waMessageId,
  });
  const job = await store.getJob(jobId);
  if (!job) return;

  const pending = job.pending;
  if (job.status === "WAITING_USER" && pending?.type === "CAPTCHA" && pending.needsImage) {
    // The captcha question was held back until its image arrived.
    const { needsImage: _, ...rest } = pending;
    const now = isoNow(deps);
    if (await store.updateJob(jobId, { pending: rest }, now, ["WAITING_USER"])) {
      await showCodePrompt(deps, ctx, jobId, "CAPTCHA", renderUserTemplate("captcha", ctx.language), [image.s3Key]);
    }
  } else if (job.status === "VERIFYING" && count >= expectedScreenshots(job.result)) {
    const done = await latestEvent(deps, jobId, "DONE");
    if (done) await runSupervisor(deps, jobId, done);
  }
}

async function onEvent(deps: EngineDeps, ctx: Ctx, jobId: string, event: ParsedEvent, waMessageId: string): Promise<void> {
  const logged = await logEvent(deps, jobId, "instinct", event.kind, ctx.mask(event.raw), eventMeta(event, waMessageId, ctx));
  // Re-read for each event: an earlier event in the same message may have changed or ended the job.
  const job = await deps.store.getJob(jobId);
  if (!job || !isActive(job.status)) return;

  switch (event.kind) {
    case "STATUS": {
      // Never forward STATUS text; at most a fixed stage message.
      const stage = nextStageToSend(event, job.stagesSent);
      if (stage) await sendStage(deps, ctx, jobId, stage);
      return;
    }
    case "IMPROVISED":
      if (job.plan.site_id) {
        await deps.store.appendImprovisation(job.plan.site_id, { at: isoNow(deps), jobId, text: ctx.mask(event.text) });
      }
      return;
    case "PAYMENT_READY":
      return paymentHandoff(deps, ctx, job, event.text);
    case "DONE":
      return onDone(deps, job, event.done, event.text, logged);
    case "FAILED":
    case "UNTAGGED":
      return runSupervisor(deps, jobId, logged);
    case "NEED_INPUT":
      break;
  }

  switch (event.needType) {
    case "OTP": {
      const stage = nextStageToSend(event, job.stagesSent);
      if (stage) await sendStage(deps, ctx, jobId, stage);
      return askForCode(deps, ctx, jobId, "OTP", renderUserTemplate("otp", ctx.language, { last4: extractLast4(event.text) }));
    }
    case "CAPTCHA": {
      const text = renderUserTemplate("captcha", ctx.language);
      const image = await recentScreenshot(deps, jobId);
      return image
        ? askForCode(deps, ctx, jobId, "CAPTCHA", text, [image])
        : askForCode(deps, ctx, jobId, "CAPTCHA", text, [], true);
    }
    case "CONSENT":
      return askForCode(deps, ctx, jobId, "CONSENT", renderUserTemplate("consent", ctx.language, { text: consentQuote(event.text) }));
    case "PAYMENT":
      return paymentHandoff(deps, ctx, job, event.text);
    case "CONFIRM_SUBMIT": {
      const stage = nextStageToSend(event, job.stagesSent);
      if (stage) await sendStage(deps, ctx, jobId, stage);
      return runSupervisor(deps, jobId, logged);
    }
    case "HELP": {
      const helps = await deps.store.incrementCounter(jobId, "helpCount", isoNow(deps));
      if (helps >= LIMITS.maxHelpPerJob) {
        // Code-enforced limit (Section 5.3): stop without asking the LLM.
        await sendToInstinct(deps, jobId, "REPLY", HELP_LIMIT_REPLY, {
          from: "system",
          kind: "LIMIT_FORCED",
          text: HELP_LIMIT_REPLY,
          meta: { limit: "helpCount", value: helps },
        });
        return;
      }
      return runSupervisor(deps, jobId, logged);
    }
    case "INFO":
    case "CHOICE":
      return runSupervisor(deps, jobId, logged);
  }
}

/** Parsed fields for the job log, with echoed profile values masked. */
function eventMeta(event: ParsedEvent, waMessageId: string, ctx: Ctx): Record<string, unknown> {
  switch (event.kind) {
    case "NEED_INPUT":
      return { waMessageId, needType: event.needType };
    case "FAILED":
      return { waMessageId, code: event.code, knownCode: event.knownCode, reason: ctx.mask(event.reason) };
    case "DONE":
      return { waMessageId, done: maskDeep(event.done, ctx.mask) };
    default:
      return { waMessageId };
  }
}

/**
 * Sets the pending prompt, then shows it (so a quick answer is never treated
 * as chatter). A captcha whose image hasn't arrived yet is shown when it does.
 */
async function askForCode(
  deps: EngineDeps,
  ctx: Ctx,
  jobId: string,
  type: CodePendingType,
  text: string,
  attachments: string[] = [],
  needsImage = false,
): Promise<void> {
  const now = isoNow(deps);
  const pending: JobPending = { type, promptToUser: text, askedAt: now, ...(needsImage ? { needsImage: true } : {}) };
  if (!(await deps.store.updateJob(jobId, { status: "WAITING_USER", pending }, now, ACTIVE_JOB_STATUSES))) return;
  if (!needsImage) await showCodePrompt(deps, ctx, jobId, type, text, attachments);
}

/**
 * Shows an OTP/captcha/consent prompt and logs it as PROMPTED with the
 * message's sk, so jobChat hides it from the supervisor (it quotes
 * code-handled text such as the consent terms).
 */
async function showCodePrompt(
  deps: EngineDeps,
  ctx: Ctx,
  jobId: string,
  type: CodePendingType,
  text: string,
  attachments: string[] = [],
): Promise<void> {
  const saved = await sayToUser(deps, ctx, text, attachments);
  await logEvent(deps, jobId, "system", "PROMPTED", ctx.mask(saved.text), { type, messageSk: saved.sk, sensitive: true });
}

function consentQuote(text: string): string {
  const quote = text.trim() || "the website's terms";
  return quote.length <= CONSENT_QUOTE_MAX ? quote : `${quote.slice(0, CONSENT_QUOTE_MAX - 1)}…`;
}

/** NEED_INPUT[PAYMENT] / PAYMENT_READY: hand the payment to the user and end the job (we never pay). */
async function paymentHandoff(deps: EngineDeps, ctx: Ctx, job: JobRecord, text: string): Promise<void> {
  const details = extractPaymentDetails(text);
  await logEvent(deps, job.jobId, "system", "PAYMENT_HANDOFF", "Payment handed over to the user", {
    ...details,
    sensitive: true,
  });
  await endJob(deps, job, "DONE", {
    result: { ...(job.result ?? {}), paymentHandoff: true, ...details },
    toUser: paymentMessage(details, ctx.language),
    attachments: job.screenshots,
  });
}

function paymentMessage(details: PaymentDetails, language: Language | null): string {
  const { amount, link, ref } = details;
  if (amount && link) {
    if (ref) return renderUserTemplate("payment", language, { amount, link, ref });
    // Appendix E's payment template always quotes a reference: drop that sentence when there is none.
    return renderUserTemplate("payment", language, { amount, link, ref: NO_REF }).replace(` Reference: ${NO_REF}.`, "");
  }
  const text = renderExtraTemplate("payment_no_details", language);
  return ref ? `${text} Reference: ${ref}.` : text;
}

/** DONE: keep the result, wait for screenshots (Section 5.2), then verify. */
async function onDone(
  deps: EngineDeps,
  job: JobRecord,
  done: Record<string, unknown> | null,
  text: string,
  logged: JobEventRecord,
): Promise<void> {
  const parsed = done ? DoneResultSchema.safeParse(done) : null;
  const result: Record<string, unknown> = parsed?.success ? parsed.data : { raw: text };
  const now = isoNow(deps);
  const verifying = await deps.store.updateJob(
    job.jobId,
    { status: "VERIFYING", verifyingSince: now, pending: null, result },
    now,
    ACTIVE_JOB_STATUSES,
  );
  if (verifying && verifying.screenshots.length >= expectedScreenshots(result)) {
    await runSupervisor(deps, job.jobId, logged);
  }
  // Otherwise: the supervisor runs when the images arrive, or the sweeper runs it after 60 s.
}

/** How many screenshots DONE promised (at least one). */
function expectedScreenshots(result: Record<string, unknown> | null): number {
  const shots = result?.["screenshots"];
  return Math.max(1, Array.isArray(shots) ? shots.length : 0);
}

export async function latestEvent(deps: EngineDeps, jobId: string, kind: string): Promise<JobEventRecord | undefined> {
  return (await deps.store.listEvents(jobId)).filter((e) => e.kind === kind).at(-1);
}

async function recentScreenshot(deps: EngineDeps, jobId: string): Promise<string | null> {
  const image = await latestEvent(deps, jobId, "IMAGE");
  const s3Key = image?.meta["s3Key"];
  if (!image || typeof s3Key !== "string") return null;
  return deps.clock.now().getTime() - sortKeyTime(image.sk) <= CAPTCHA_IMAGE_MAX_AGE_MS ? s3Key : null;
}
