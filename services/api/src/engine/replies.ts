// Section 5.5: the user's reply while a job is WAITING_USER.
// OTP / captcha / consent replies are forwarded by code and never reach the
// LLM (logged hidden or marked sensitive). An answer to a router question is
// logged as USER_ANSWER and handed to the supervisor, unless the question was
// really asking for a code: then the code is forwarded like an OTP reply.

import {
  asksForCode,
  extractCode,
  isConsentAgreement,
  renderExtraTemplate,
  looksLikeCodeReply,
  type JobEventRecord,
  type JobPending,
  type JobRecord,
  type MessageRecord,
  type PendingType,
} from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { codeHistory, ctxForJob, isoNow, makeCtx, nearCode, safeUserText, sortKeyTime, type Ctx } from "./context.js";
import { saveDetailsFromChat } from "./details.js";
import { sendToInstinct } from "./jobs.js";
import { logEvent, sayToUser, step } from "./say.js";
import { jobChat, runSupervisor } from "./supervisor.js";

const CONSENT_YES = "The user agrees. Continue.";
const CONSENT_NO = "The user does not agree. Stop and reply FAILED: USER_DECLINED.";

type CodeType = "OTP" | "CAPTCHA";

/** Returns false if the job was no longer waiting (another invocation got there first). */
export async function handleReply(deps: EngineDeps, job: JobRecord, message: MessageRecord): Promise<boolean> {
  const { store } = deps;
  const pending = job.pending;
  const now = isoNow(deps);
  const type = pending?.type ?? "ROUTER_QUESTION";
  // codeForwardedAt is set in the claim itself, so a message that loses the race sees it at once.
  const forwardsCode = type === "OTP" || type === "CAPTCHA";
  const claimed = await store.updateJob(
    job.jobId,
    { status: "RUNNING", pending: null, lastUserAt: now, ...(forwardsCode ? { codeForwardedAt: now } : {}) },
    now,
    ["WAITING_USER"],
  );
  if (!claimed) return false;
  const ctx = await ctxForJob(deps, claimed);

  if (type === "ROUTER_QUESTION") {
    await answerRouterQuestion(deps, ctx, claimed, message, pending);
    return true;
  }
  if (claimed.guest === true && type !== "CONSENT") {
    // A guest's reply never reaches Instinct as free text: only the code itself.
    const code = extractCode(message.text, type);
    if (code === null) {
      await deps.store.updateJob(job.jobId, { status: "WAITING_USER", pending }, isoNow(deps), ["RUNNING"]);
      await logEvent(deps, job.jobId, "user", "USER_REPLY", `${type === "OTP" ? "OTP" : "Captcha text"}: [not a code, asked again]`, {
        pendingType: type,
        messageSk: message.sk,
        sensitive: true,
      });
      await sayToUser(deps, ctx, renderExtraTemplate("guest_code_only", ctx.language));
      return true;
    }
    await forwardOrReopen(deps, job.jobId, pending, () =>
      forwardCode(deps, job.jobId, type, code, "USER_REPLY", { pendingType: type, messageSk: message.sk, sensitive: true }),
    );
    return true;
  }
  await forwardOrReopen(deps, job.jobId, pending, () => forwardCodeReply(deps, ctx, job.jobId, type, message));
  return true;
}

/** Runs a forward; if it fails nothing reached Instinct, so the prompt is reopened for the user to send again. */
async function forwardOrReopen(
  deps: EngineDeps,
  jobId: string,
  pending: JobPending | null,
  forward: () => Promise<void>,
): Promise<void> {
  try {
    await forward();
  } catch (err) {
    await deps.store.updateJob(jobId, { status: "WAITING_USER", pending }, isoNow(deps), ["RUNNING"]);
    throw err;
  }
}

async function forwardCodeReply(
  deps: EngineDeps,
  ctx: Ctx,
  jobId: string,
  type: Exclude<PendingType, "ROUTER_QUESTION">,
  message: MessageRecord,
): Promise<void> {
  const text = message.text.trim();
  // sensitive: buildSupervisorInput blanks these events; messageSk lets jobChat hide the chat message too.
  const meta = { pendingType: type, messageSk: message.sk, sensitive: true };
  if (type === "CONSENT") {
    const agreed = isConsentAgreement(text);
    await logEvent(deps, jobId, "user", "USER_REPLY", safeUserText(ctx, text, false), { ...meta, agreed });
    const reply = agreed ? CONSENT_YES : CONSENT_NO;
    await sendToInstinct(deps, jobId, "CONSENT", reply, {
      from: "system",
      kind: "FORWARDED",
      text: reply,
      meta: { type, agreed, sensitive: true },
    });
    return;
  }
  await forwardCode(deps, jobId, type, text, "USER_REPLY", meta);
}

/** Sends an OTP / captcha answer to Instinct; the job log only ever holds "OTP: [hidden]". */
async function forwardCode(
  deps: EngineDeps,
  jobId: string,
  type: CodeType,
  text: string,
  logKind: "USER_REPLY" | "USER_ANSWER",
  meta: Record<string, unknown>,
): Promise<void> {
  const label = type === "OTP" ? "OTP" : "Captcha text";
  const hidden = `${label}: [hidden]`;
  await logEvent(deps, jobId, "user", logKind, hidden, meta);
  await sendToInstinct(deps, jobId, type, `${label}: ${text}`, {
    from: "system",
    kind: "FORWARDED",
    text: hidden,
    meta: { type, sensitive: true },
  });
}

/**
 * The user's answer to a router question: logged and handed to the supervisor.
 * If the question asked for missing details (a reply_to_agent placeholder the
 * profile lacked), what the user typed is saved first, so the supervisor's next
 * {{field}} can be filled instead of asking again.
 */
async function answerRouterQuestion(
  deps: EngineDeps,
  ctx: Ctx,
  job: JobRecord,
  message: MessageRecord,
  pending: JobPending | null,
): Promise<void> {
  const events = await deps.store.listEvents(job.jobId);
  const question = events.filter((e) => e.kind === "ASK_USER" && e.meta["notSent"] === undefined).at(-1);
  const text = message.text.trim();

  // Backstop for an OTP/captcha request that reached the supervisor under another label:
  // a code given as the answer goes straight to Instinct, never to the LLM.
  const codeType = looksLikeCodeReply(text) ? codeAskedFor(question, events) : null;
  const code = codeType && job.guest === true ? extractCode(text, codeType) : text;
  if (codeType && code !== null) {
    await forwardOrReopen(deps, job.jobId, pending, () =>
      forwardCode(deps, job.jobId, codeType, code, "USER_ANSWER", { messageSk: message.sk, sensitive: true, codeType }),
    );
    const now = isoNow(deps);
    await step(deps, job.jobId, "code forwarded", () => deps.store.updateJob(job.jobId, { codeForwardedAt: now }, now));
    return;
  }

  const asked = question?.meta["missingFields"];
  const fields = Array.isArray(asked) ? asked.filter((f): f is string => typeof f === "string") : [];
  let current = ctx;
  if (fields.length > 0) {
    // The extractor needs ordinary values (a meter number may look like a code): IDs are still hidden.
    const chat = await jobChat(deps, job, ctx, events, { codes: false });
    const profile = await saveDetailsFromChat(deps, job.userId, chat, fields);
    if (profile) current = makeCtx(ctx.conversationId, ctx.jobId, ctx.language, profile);
  }
  const codes = nearCode(codeHistory(job, events), sortKeyTime(message.sk));
  const answer = await logEvent(deps, job.jobId, "user", "USER_ANSWER", safeUserText(current, text, codes), {
    messageSk: message.sk,
  });
  await runSupervisor(deps, job.jobId, answer);
}

/** OTP / CAPTCHA if the open question, or the Instinct message behind it, asks for a code. */
function codeAskedFor(question: JobEventRecord | undefined, events: readonly JobEventRecord[]): CodeType | null {
  const fromInstinct = events.filter((e) => e.from === "instinct" && e.kind !== "IMAGE").at(-1);
  return (question ? asksForCode(question.text) : null) ?? (fromInstinct ? asksForCode(fromInstinct.text) : null);
}
