// process Lambda: one user message, already saved by the api Lambda.
// Routes it to the waiting job, a holding reply, or planning.

import {
  looksLikeCodeReply,
  renderExtraTemplate,
  renderUserTemplate,
  type ConversationRecord,
  type JobRecord,
  type Language,
  type MessageRecord,
  type ProcessEvent,
  type UserRecord,
} from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { codeHistory, ctxForJob, errorMessage, isTerminal, isoNow, makeCtx, nearCode, safeUserText } from "./context.js";
import { planAndStart } from "./planning.js";
import { handleReply } from "./replies.js";
import { logEvent, sayToUser } from "./say.js";

/** A code-like message this soon after an OTP/captcha prompt or forward is treated as a code. */
const RECENT_CODE_MS = 15 * 60_000;

export async function handleUserMessage(deps: EngineDeps, event: ProcessEvent): Promise<void> {
  const { conversationId, messageSk } = event;
  let language: Language | null = null;
  try {
    // Async invocations are delivered at least once: a second delivery would forward or plan twice.
    if (!(await deps.store.claimOnce(`msg#${conversationId}#${messageSk}`, isoNow(deps)))) {
      deps.log.info("process: message already handled", { conversationId, messageSk });
      return;
    }
    const conversation = await deps.store.getConversation(conversationId);
    const [message, user] = conversation
      ? await Promise.all([deps.store.getMessage(conversationId, messageSk), deps.store.getUser(conversation.userId)])
      : [null, null];
    if (!conversation || !message || !user || message.role !== "user") {
      deps.log.warn("process: nothing to do", {
        conversationId,
        messageSk,
        conversation: !!conversation,
        message: message?.role ?? null,
        user: !!user,
      });
      return;
    }
    language = conversation.language;
    await route(deps, conversation, user, message, true, event.guestIp);
  } catch (err) {
    // Async Lambda invocations are retried on error, which would plan or forward twice: report and return.
    deps.log.error("process failed", { conversationId, messageSk, message: errorMessage(err) });
    try {
      await sayToUser(deps, makeCtx(conversationId, null, language, {}), renderExtraTemplate("error", language));
    } catch (sayErr) {
      deps.log.error("could not send the error message", { conversationId, message: errorMessage(sayErr) });
    }
  }
}

async function route(
  deps: EngineDeps,
  conversation: ConversationRecord,
  user: UserRecord,
  message: MessageRecord,
  mayRetry: boolean,
  guestIp: string | undefined,
): Promise<void> {
  const activeJobId = conversation.activeJobId;
  if (activeJobId) {
    const job = await deps.store.getJob(activeJobId);
    if (!job || isTerminal(job.status)) {
      // A job that ended without releasing the conversation (e.g. a crash mid-endJob). Plan from
      // this message on, so the old task, and anything typed for it (an OTP), isn't planned again.
      const contextStartSk = await previousMessageSk(deps, conversation.conversationId, message.sk);
      await deps.store.releaseConversation(conversation.conversationId, activeJobId, contextStartSk, isoNow(deps));
      return planAndStart(
        deps,
        { ...conversation, activeJobId: null, contextStartSk: contextStartSk ?? conversation.contextStartSk },
        user,
        guestIp,
      );
    }
    // A captcha whose picture hasn't been shown yet: nothing was asked, so this isn't the answer.
    const awaitingImage = job.pending?.type === "CAPTCHA" && job.pending.needsImage === true;
    if (job.status === "WAITING_USER" && !awaitingImage) {
      if (await handleReply(deps, job, message)) return;
      // The job stopped waiting between our read and write: look again, once.
      const fresh = mayRetry ? await deps.store.getConversation(conversation.conversationId) : null;
      if (fresh) return route(deps, fresh, user, message, false, guestIp);
    }
    return holding(deps, job, message);
  }
  return planAndStart(deps, conversation, user, guestIp);
}

/** The newest message before `sk` (undefined if there is none). */
async function previousMessageSk(deps: EngineDeps, conversationId: string, sk: string): Promise<string | undefined> {
  return (await deps.store.lastMessages(conversationId, 5)).filter((m) => m.sk < sk).at(-1)?.sk;
}

/** The job is busy (or queued): short holding reply, logged (Section 5.5). */
async function holding(deps: EngineDeps, job: JobRecord, message: MessageRecord): Promise<void> {
  const now = isoNow(deps);
  await deps.store.updateJob(job.jobId, { lastUserAt: now }, now);
  const [ctx, events] = await Promise.all([ctxForJob(deps, job), deps.store.listEvents(job.jobId)]);
  const history = codeHistory(job, events);
  const at = Date.parse(now);
  // A code typed again, corrected, or sent before the prompt reached the user: hidden like
  // a forwarded one (sensitive + messageSk, so the supervisor's chat hides it too).
  const codeExpected =
    job.pending?.type === "OTP" ||
    job.pending?.type === "CAPTCHA" ||
    nearCode(history, at, RECENT_CODE_MS) ||
    job.plan.flow.includes("LOGIN_OTP");
  if (looksLikeCodeReply(message.text) && codeExpected) {
    await logEvent(deps, job.jobId, "user", "USER_WHILE_RUNNING", "[hidden]", { messageSk: message.sk, sensitive: true });
  } else {
    await logEvent(deps, job.jobId, "user", "USER_WHILE_RUNNING", safeUserText(ctx, message.text, nearCode(history, at)), {
      messageSk: message.sk,
    });
  }
  await sayToUser(deps, ctx, renderUserTemplate("holding", ctx.language));
}
