// process Lambda: one user message, already saved by the api Lambda.
// Routes it to the waiting job, a holding reply, or planning.

import {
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
import { ctxForJob, errorMessage, isTerminal, isoNow, makeCtx } from "./context.js";
import { planAndStart } from "./planning.js";
import { handleReply } from "./replies.js";
import { logEvent, sayToUser } from "./say.js";

export async function handleUserMessage(deps: EngineDeps, event: ProcessEvent): Promise<void> {
  const { conversationId, messageSk } = event;
  let language: Language | null = null;
  try {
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
    await route(deps, conversation, user, message, true);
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
): Promise<void> {
  const activeJobId = conversation.activeJobId;
  if (activeJobId) {
    const job = await deps.store.getJob(activeJobId);
    if (!job || isTerminal(job.status)) {
      // A job that ended without releasing the conversation (e.g. a crash mid-endJob).
      await deps.store.releaseConversation(conversation.conversationId, activeJobId, undefined, isoNow(deps));
      return planAndStart(deps, { ...conversation, activeJobId: null }, user);
    }
    if (job.status === "WAITING_USER") {
      if (await handleReply(deps, job, message)) return;
      // The job stopped waiting between our read and write: look again, once.
      const fresh = mayRetry ? await deps.store.getConversation(conversation.conversationId) : null;
      if (fresh) return route(deps, fresh, user, message, false);
    }
    return holding(deps, job, message);
  }
  return planAndStart(deps, conversation, user);
}

/** The job is busy (or queued): short holding reply, logged (Section 5.5). */
async function holding(deps: EngineDeps, job: JobRecord, message: MessageRecord): Promise<void> {
  const now = isoNow(deps);
  await deps.store.updateJob(job.jobId, { lastUserAt: now }, now);
  const ctx = await ctxForJob(deps, job);
  await logEvent(deps, job.jobId, "user", "USER_WHILE_RUNNING", ctx.mask(message.text), { messageSk: message.sk });
  await sayToUser(deps, ctx, renderUserTemplate("holding", ctx.language));
}
