// Section 5.5: the user's reply while a job is WAITING_USER.
// OTP / captcha / consent replies are forwarded by code and never reach the
// LLM (logged hidden or marked sensitive). An answer to a router question is
// logged as USER_ANSWER and handed to the supervisor.

import { isConsentAgreement, type JobRecord, type MessageRecord, type PendingType } from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { ctxForJob, isoNow, makeCtx, type Ctx } from "./context.js";
import { saveDetailsFromChat } from "./details.js";
import { sendToInstinct } from "./jobs.js";
import { logEvent } from "./say.js";
import { jobChat, runSupervisor } from "./supervisor.js";

export const CONSENT_YES = "The user agrees. Continue.";
export const CONSENT_NO = "The user does not agree. Stop and reply FAILED: USER_DECLINED.";

/** Returns false if the job was no longer waiting (another invocation got there first). */
export async function handleReply(deps: EngineDeps, job: JobRecord, message: MessageRecord): Promise<boolean> {
  const { store } = deps;
  const pending = job.pending;
  const now = isoNow(deps);
  const claimed = await store.updateJob(job.jobId, { status: "RUNNING", pending: null, lastUserAt: now }, now, [
    "WAITING_USER",
  ]);
  if (!claimed) return false;
  const ctx = await ctxForJob(deps, claimed);

  const type = pending?.type ?? "ROUTER_QUESTION";
  if (type === "ROUTER_QUESTION") {
    await answerRouterQuestion(deps, ctx, claimed, message);
    return true;
  }
  try {
    await forwardCodeReply(deps, ctx, job.jobId, type, message);
  } catch (err) {
    // Nothing reached Instinct: reopen the prompt so the user can send it again.
    await store.updateJob(job.jobId, { status: "WAITING_USER", pending }, isoNow(deps), ["RUNNING"]);
    throw err;
  }
  return true;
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
    await logEvent(deps, jobId, "user", "USER_REPLY", ctx.mask(text), { ...meta, agreed });
    const reply = agreed ? CONSENT_YES : CONSENT_NO;
    await sendToInstinct(deps, jobId, "CONSENT", reply, {
      from: "system",
      kind: "FORWARDED",
      text: reply,
      meta: { type, agreed, sensitive: true },
    });
    return;
  }
  const label = type === "OTP" ? "OTP" : "Captcha text";
  const hidden = `${label}: [hidden]`;
  await logEvent(deps, jobId, "user", "USER_REPLY", hidden, meta);
  await sendToInstinct(deps, jobId, type, `${label}: ${text}`, {
    from: "system",
    kind: "FORWARDED",
    text: hidden,
    meta: { type, sensitive: true },
  });
}

/**
 * If the question asked for missing details (a reply_to_agent placeholder the
 * profile lacked), save what the user typed first, so the supervisor's next
 * {{field}} can be filled instead of asking again.
 */
async function answerRouterQuestion(deps: EngineDeps, ctx: Ctx, job: JobRecord, message: MessageRecord): Promise<void> {
  const events = await deps.store.listEvents(job.jobId);
  const question = events.filter((e) => e.kind === "ASK_USER" && e.meta["notSent"] === undefined).at(-1);
  const asked = question?.meta["missingFields"];
  const fields = Array.isArray(asked) ? asked.filter((f): f is string => typeof f === "string") : [];

  let current = ctx;
  if (fields.length > 0) {
    const profile = await saveDetailsFromChat(deps, job.userId, await jobChat(deps, job, ctx, events), fields);
    if (profile) current = makeCtx(ctx.conversationId, ctx.jobId, ctx.language, profile);
  }
  const answer = await logEvent(deps, job.jobId, "user", "USER_ANSWER", current.mask(message.text.trim()), {
    messageSk: message.sk,
  });
  await runSupervisor(deps, job.jobId, answer);
}
