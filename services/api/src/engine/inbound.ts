// inbound Lambda: one Instinct message (text, image, or image with caption).
// First decide which job the message belongs to (the lock holder, unless it
// was sent before the holder's task or after its job ended); then images
// (always saved to that job), then each parsed event in order: logged, then
// routed by code (Section 5.2) or to the supervisor.
//
// Instinct text is masked (mask.ts) before it is logged, so details it echoes
// back never land in the job log or reach the LLM; code-handled templates use
// the unmasked text, which only the user sees. With no job to mask it with,
// the text is not stored at all.
//
// Guest jobs (docs/GUEST-MODE.md) are lookups: a request for an OTP, consent,
// payment or a submit confirmation ends them (defence in depth behind planning).

import {
  ACTIVE_JOB_STATUSES,
  DoneResultSchema,
  LIMITS,
  asksForCode,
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
import { UNASSIGNED_JOB_ID, ctxForJob, isActive, isTerminal, isoNow, sortKeyTime, type Ctx } from "./context.js";
import { endJob, looksLikeJobId, screenshotJobId, sendToInstinct } from "./jobs.js";
import { maskDeep } from "./mask.js";
import { logEvent, sayToUser, sendStage, step } from "./say.js";
import { runSupervisor } from "./supervisor.js";

/** A screenshot this recent is the captcha Instinct is asking about. */
const CAPTCHA_IMAGE_MAX_AGE_MS = 2 * 60_000;
/**
 * A message WhatsApp-timestamped this long before the holder's task was queued was
 * sent before Instinct had that task: it belongs to an earlier job. The slack covers
 * the bridge's send delay and clock differences.
 */
const BEFORE_TASK_SLACK_MS = 5_000;
const CONSENT_QUOTE_MAX = 500;
/** Stands in for a missing payment reference while rendering, then its sentence is removed. */
const NO_REF = "__no_ref__";
const HELP_LIMIT_REPLY = "Please stop and reply FAILED: UNKNOWN with what you tried.";

/** NEED_INPUT types that end a guest job. CAPTCHA stays allowed: public pages show them and the answer is not personal. */
const GUEST_FORBIDDEN_NEEDS: ReadonlySet<string> = new Set(["OTP", "CONSENT", "PAYMENT", "CONFIRM_SUBMIT"]);

type CodePendingType = Exclude<JobPending["type"], "ROUTER_QUESTION">;
type CodeAsk = "OTP" | "CAPTCHA";

export async function handleInstinctMessage(deps: EngineDeps, msg: InboundMessage): Promise<void> {
  const { store } = deps;
  const holderId = await store.getLockHolder();
  const holder = holderId ? await store.getJob(holderId) : null;

  // An image filed under another job was received before the bridge sent anything
  // for the holder, so the whole message belongs to that other job.
  const folder = msg.image ? screenshotJobId(msg.image.s3Key) : null;
  if (folder !== null && folder !== holderId) {
    const owner = await store.getJob(folder);
    if (owner) return recordLate(deps, owner, msg, "other_job", false);
    if (looksLikeJobId(folder)) return ignore(deps, msg, holderId, "unknown_job");
    // Otherwise the bridge didn't know the job (e.g. "UNASSIGNED"): judge by the lock holder.
  }

  if (!holder) return ignore(deps, msg, holderId, "no_job");
  // Ended but still holding the lock: Instinct's answer to the stop, or a late result.
  if (isTerminal(holder.status)) return recordLate(deps, holder, msg, "job_ended", true);
  // QUEUED: the task is being sent right now, so this is about an earlier job.
  if (!isActive(holder.status)) return ignore(deps, msg, holderId, "job_starting");
  if (holder.sentAt && Date.parse(msg.receivedAt) < Date.parse(holder.sentAt) - BEFORE_TASK_SLACK_MS) {
    return ignore(deps, msg, holderId, "before_task");
  }

  const { jobId } = holder;
  const now = isoNow(deps);
  const running =
    holder.status === "SENT"
      ? await store.updateJob(jobId, { status: "RUNNING", lastInstinctAt: now }, now, ["SENT"])
      : null;
  if (!running) await store.updateJob(jobId, { lastInstinctAt: now }, now);
  const ctx = await ctxForJob(deps, holder);
  const events = parseInstinctMessage(msg.text);

  const image = msg.image;
  if (image && (await firstTime(deps, msg.waMessageId, "img"))) {
    // A captcha question in the same message shows this image itself.
    const captchaAskFollows = events.some((e) => codeAskOf(e) === "CAPTCHA");
    await step(deps, jobId, "inbound image", () => onImage(deps, ctx, jobId, msg.waMessageId, image, captchaAskFollows));
  }
  for (const [i, event] of events.entries()) {
    // SQS may deliver the same message again (e.g. after a Lambda timeout): handle each part once.
    if (!(await firstTime(deps, msg.waMessageId, String(i)))) continue;
    await step(deps, jobId, `inbound ${event.kind}`, () => onEvent(deps, ctx, jobId, event, msg.waMessageId));
  }
}

/** Idempotency marker for one part of a WhatsApp message (an event index, "img", ...). */
function firstTime(deps: EngineDeps, waMessageId: string, part: string): Promise<boolean> {
  return deps.store.claimOnce(`wa#${waMessageId}#${part}`, isoNow(deps));
}

/** Parsed kinds, for logs that may not hold the text. */
function eventKinds(text: string): string[] {
  return parseInstinctMessage(text).map((e) => (e.kind === "NEED_INPUT" ? `NEED_INPUT[${e.needType}]` : e.kind));
}

/** No job to attribute (or mask) the message with: log that it came, never what it said. */
async function ignore(deps: EngineDeps, msg: InboundMessage, lockHolder: string | null, reason: string): Promise<void> {
  if (!(await firstTime(deps, msg.waMessageId, "ignored"))) return;
  await logEvent(deps, UNASSIGNED_JOB_ID, "system", "IGNORED", "[not stored]", {
    waMessageId: msg.waMessageId,
    length: msg.text.length,
    kinds: eventKinds(msg.text),
    s3Key: msg.image?.s3Key ?? null,
    lockHolder,
    reason,
  });
  deps.log.info("inbound: ignored", { waMessageId: msg.waMessageId, lockHolder, reason });
}

/**
 * A message for a job that has ended (or was not the holder): kept on that job, masked
 * with its user's profile, and never routed. `draining`: the job still holds the lock,
 * which the sweeper releases once Instinct has been quiet for a while.
 */
async function recordLate(
  deps: EngineDeps,
  job: JobRecord,
  msg: InboundMessage,
  reason: string,
  draining: boolean,
): Promise<void> {
  const { store } = deps;
  const now = isoNow(deps);
  if (draining) await store.updateJob(job.jobId, { lastInstinctAt: now }, now);
  if (msg.image && (await firstTime(deps, msg.waMessageId, "img"))) {
    // For the record only: it is never attached to another job's messages.
    await store.addScreenshot(job.jobId, msg.image.s3Key, now);
    await logEvent(deps, job.jobId, "instinct", "IMAGE", "Screenshot received", {
      s3Key: msg.image.s3Key,
      mimeType: msg.image.mimeType,
      waMessageId: msg.waMessageId,
      late: true,
      reason,
    });
  }
  if (msg.text.trim() !== "" && (await firstTime(deps, msg.waMessageId, "late"))) {
    const ctx = await ctxForJob(deps, job);
    await logEvent(deps, job.jobId, "system", "IGNORED", ctx.mask(msg.text), {
      waMessageId: msg.waMessageId,
      kinds: eventKinds(msg.text),
      status: job.status,
      reason,
    });
  }
  deps.log.info("inbound: late message kept on its job", { waMessageId: msg.waMessageId, jobId: job.jobId, reason });
}

async function onImage(
  deps: EngineDeps,
  ctx: Ctx,
  jobId: string,
  waMessageId: string,
  image: { s3Key: string; mimeType: string },
  captchaAskFollows: boolean,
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

  if (job.status === "WAITING_USER" && job.pending?.type === "CAPTCHA") {
    // The question came before its image (needsImage), or Instinct sent a fresh
    // captcha after the prompt went out: show the prompt with this image.
    if (!captchaAskFollows) await showCaptcha(deps, ctx, job, image.s3Key);
  } else if (job.status === "VERIFYING" && count - (job.screenshotsAtDone ?? 0) >= expectedScreenshots(job)) {
    const done = await latestEvent(deps, jobId, "DONE");
    if (done) await runSupervisor(deps, jobId, done);
  }
}

/** OTP or captcha request, also when Instinct asked for one under another label (INFO, CHOICE, HELP, untagged). */
function codeAskOf(event: ParsedEvent): CodeAsk | null {
  if (event.kind === "UNTAGGED") return asksForCode(event.text);
  if (event.kind !== "NEED_INPUT") return null;
  switch (event.needType) {
    case "OTP":
    case "CAPTCHA":
      return event.needType;
    case "INFO":
    case "CHOICE":
    case "HELP":
      return asksForCode(event.text);
    default:
      return null;
  }
}

async function onEvent(deps: EngineDeps, ctx: Ctx, jobId: string, event: ParsedEvent, waMessageId: string): Promise<void> {
  const codeAsk = codeAskOf(event);
  const logged = await logEvent(deps, jobId, "instinct", event.kind, ctx.mask(event.raw), eventMeta(event, waMessageId, ctx, codeAsk));
  // Re-read for each event: an earlier event in the same message may have changed or ended the job.
  const job = await deps.store.getJob(jobId);
  if (!job || !isActive(job.status)) return;
  const forbidden = job.guest === true ? guestForbidden(event, codeAsk) : null;
  if (forbidden) return stopGuestJob(deps, ctx, job, forbidden);
  // NEED_INPUT[OTP] / [CAPTCHA], or the same request under another label: never sent to the LLM.
  if (codeAsk) return askOtpOrCaptcha(deps, ctx, job, codeAsk, event.text);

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
    case "CONSENT":
      return openPrompt(deps, ctx, jobId, "CONSENT", renderUserTemplate("consent", ctx.language, { text: consentQuote(event.text) }));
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
        // Code-enforced limit (Section 5.3): stop without asking the LLM. Count it as the
        // one retry Appendix C allows, so the FAILED it asks for ends the job.
        if (job.counters.retryCount < 1) await deps.store.incrementCounter(jobId, "retryCount", isoNow(deps));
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

/** What a guest job may not do in this event (e.g. "NEED_INPUT[OTP]"), or null if it may go on. */
function guestForbidden(event: ParsedEvent, codeAsk: CodeAsk | null): string | null {
  // Also an OTP asked for under another label (INFO, CHOICE, HELP, untagged).
  if (codeAsk === "OTP") return "NEED_INPUT[OTP]";
  if (event.kind === "PAYMENT_READY") return "PAYMENT_READY";
  if (event.kind === "NEED_INPUT" && GUEST_FORBIDDEN_NEEDS.has(event.needType)) return `NEED_INPUT[${event.needType}]`;
  return null;
}

/** Ends a guest job that went beyond a lookup: Instinct is told to stop, the user hears what the demo can do. */
async function stopGuestJob(deps: EngineDeps, ctx: Ctx, job: JobRecord, what: string): Promise<void> {
  await logEvent(deps, job.jobId, "system", "GUEST_LIMIT", "Stopped: the public demo only does lookups", { blocked: what });
  await endJob(deps, job, "ABORTED", {
    failure: { code: "GUEST_LIMIT", reason: `Public demo: ${what} is not allowed` },
    stopInstinct: true,
    toUser: renderExtraTemplate("guest_lookup_only", ctx.language),
  });
}

/** Parsed fields for the job log, with echoed profile values masked. */
function eventMeta(event: ParsedEvent, waMessageId: string, ctx: Ctx, codeAsk: CodeAsk | null): Record<string, unknown> {
  // A code request under another label is hidden from the LLM, as NEED_INPUT[OTP] / [CAPTCHA] are by their type.
  const ownLabel = event.kind === "NEED_INPUT" && event.needType === codeAsk;
  const asCode = codeAsk && !ownLabel ? { handledAs: codeAsk, sensitive: true } : {};
  switch (event.kind) {
    case "NEED_INPUT":
      return { waMessageId, needType: event.needType, ...asCode };
    case "FAILED":
      return { waMessageId, code: event.code, knownCode: event.knownCode, reason: ctx.mask(event.reason) };
    case "DONE":
      return { waMessageId, done: maskDeep(event.done, ctx.mask) };
    default:
      return { waMessageId, ...asCode };
  }
}

/** Asks the user for the OTP or captcha text Instinct wants. */
async function askOtpOrCaptcha(deps: EngineDeps, ctx: Ctx, job: JobRecord, type: CodeAsk, text: string): Promise<void> {
  if (type === "OTP") {
    const stage = nextStageToSend({ kind: "NEED_INPUT", needType: "OTP" }, job.stagesSent);
    if (stage) await sendStage(deps, ctx, job.jobId, stage);
    return openPrompt(deps, ctx, job.jobId, "OTP", renderUserTemplate("otp", ctx.language, { last4: extractLast4(text) }));
  }
  const captcha = renderUserTemplate("captcha", ctx.language);
  const image = await newCaptchaImage(deps, job.jobId);
  return image
    ? openPrompt(deps, ctx, job.jobId, "CAPTCHA", captcha, [image])
    : openPrompt(deps, ctx, job.jobId, "CAPTCHA", captcha, [], true);
}

/**
 * Sets the pending prompt, then shows it (so a quick answer is never treated
 * as chatter). A captcha whose image hasn't arrived yet is shown when it does,
 * or by the sweeper without it.
 */
async function openPrompt(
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
  // The consent prompt quotes the website on purpose (braces removed by consentQuote): its
  // wording (e.g. "router") must not turn the question into "checking something" while
  // the user's next message is taken as the answer.
  const saved = await sayToUser(deps, ctx, text, attachments, { trusted: type === "CONSENT" });
  await logEvent(deps, jobId, "system", "PROMPTED", saved.text, { type, messageSk: saved.sk, sensitive: true });
}

/** Shows the pending captcha prompt with `image` (or without one) and restarts its wait. */
async function showCaptcha(deps: EngineDeps, ctx: Ctx, job: JobRecord, image: string | null): Promise<void> {
  if (job.pending?.type !== "CAPTCHA") return;
  const { needsImage: _, ...rest } = job.pending;
  const now = isoNow(deps);
  if (!(await deps.store.updateJob(job.jobId, { pending: { ...rest, askedAt: now } }, now, ["WAITING_USER"]))) return;
  await showCodePrompt(deps, ctx, job.jobId, "CAPTCHA", renderUserTemplate("captcha", ctx.language), image ? [image] : []);
}

/**
 * Sweeper fallback for a captcha question whose image never came: show it now, with
 * a screenshot received since the question if there is one.
 */
export async function showHeldCaptcha(deps: EngineDeps, job: JobRecord): Promise<void> {
  const askedAt = job.pending?.askedAt ?? job.updatedAt;
  const image = (await deps.store.listEvents(job.jobId)).filter((e) => e.kind === "IMAGE" && e.sk > askedAt).at(-1);
  const s3Key = image?.meta["s3Key"];
  await showCaptcha(deps, await ctxForJob(deps, job), job, typeof s3Key === "string" ? s3Key : null);
}

function consentQuote(text: string): string {
  // Braces could read as a template placeholder: show them as parentheses.
  const quote = text.trim().replace(/\{/g, "(").replace(/\}/g, ")") || "the website's terms";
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
    // A link or reference the leak check trips over must not cost the user the handoff.
    fallbackToUser: renderExtraTemplate("payment_no_details", ctx.language),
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
  // maskDeep without masking: only makes the numbers storable (DynamoDB rejects unsafe integers).
  const result = maskDeep(parsed?.success ? parsed.data : { raw: text }, (s) => s) as Record<string, unknown>;
  // Only screenshots sent with this DONE count towards it, not earlier ones (e.g. a captcha).
  const screenshotsAtDone = job.screenshots.length - (await imagesSentWith(deps, job.jobId, logged));
  const now = isoNow(deps);
  const verifying = await deps.store.updateJob(
    job.jobId,
    { status: "VERIFYING", verifyingSince: now, pending: null, result, screenshotsAtDone },
    now,
    ACTIVE_JOB_STATUSES,
  );
  if (verifying && verifying.screenshots.length - screenshotsAtDone >= expectedScreenshots(verifying)) {
    await runSupervisor(deps, job.jobId, logged);
  }
  // Otherwise: the supervisor runs when the images arrive, or the sweeper runs it after 60 s.
}

/**
 * Images Instinct sent right before this DONE: walking back from it, IMAGE events
 * with nothing in between except other parts of the DONE's own WhatsApp message
 * (and the stage messages they triggered).
 */
async function imagesSentWith(deps: EngineDeps, jobId: string, done: JobEventRecord): Promise<number> {
  const before = (await deps.store.listEvents(jobId)).filter((e) => e.sk < done.sk).reverse();
  let images = 0;
  for (const e of before) {
    if (e.kind === "IMAGE") images += 1;
    else if (e.kind !== "STAGE" && e.meta["waMessageId"] !== done.meta["waMessageId"]) break;
  }
  return images;
}

/** Screenshots to wait for after DONE: the result page for lookups, else what DONE promised (at least one). */
function expectedScreenshots(job: JobRecord): number {
  if (job.plan.task_type === "STATUS_CHECK" || job.plan.task_type === "INFO") return 1;
  const shots = job.result?.["screenshots"];
  return Math.max(1, Array.isArray(shots) ? shots.length : 0);
}

export async function latestEvent(deps: EngineDeps, jobId: string, kind: string): Promise<JobEventRecord | undefined> {
  return (await deps.store.listEvents(jobId)).filter((e) => e.kind === kind).at(-1);
}

/**
 * The latest screenshot, if it is recent and came after the last captcha prompt or
 * answer: an image the user has already been shown is not a new captcha.
 */
async function newCaptchaImage(deps: EngineDeps, jobId: string): Promise<string | null> {
  const events = await deps.store.listEvents(jobId);
  const image = events.filter((e) => e.kind === "IMAGE").at(-1);
  const s3Key = image?.meta["s3Key"];
  if (!image || typeof s3Key !== "string") return null;
  if (deps.clock.now().getTime() - sortKeyTime(image.sk) > CAPTCHA_IMAGE_MAX_AGE_MS) return null;
  const lastCaptcha = events
    .filter((e) => (e.kind === "PROMPTED" || e.kind === "FORWARDED") && e.meta["type"] === "CAPTCHA")
    .at(-1);
  return !lastCaptcha || image.sk > lastCaptcha.sk ? s3Key : null;
}
