// Router planning mode (Appendix A) for a conversation with no active job:
// plan, fill missing details from the chat, create the job, start or queue it.

import {
  PLANNING_SYSTEM_PROMPT,
  PlanningOutputSchema,
  buildPlanningInput,
  callJson,
  newJobId,
  renderExtraTemplate,
  renderUserTemplate,
  type ChatLine,
  type ConversationRecord,
  type JobRecord,
  type PlanningOutput,
  type UserRecord,
} from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { errorMessage, isoNow, makeCtx } from "./context.js";
import { missingFields, needDetailsText, saveDetailsFromChat } from "./details.js";
import { tryStartJob } from "./jobs.js";
import { logEvent, sayToUser } from "./say.js";

const PLANNING_CHAT_MESSAGES = 20;
const JOB_ID_TRIES = 5;

export async function planAndStart(deps: EngineDeps, conversation: ConversationRecord, user: UserRecord): Promise<void> {
  const { store } = deps;
  const { conversationId } = conversation;
  // Only chat after the last finished job, so "thanks" doesn't re-plan it.
  const chat: ChatLine[] = (
    await store.lastMessages(conversationId, PLANNING_CHAT_MESSAGES, { afterSk: conversation.contextStartSk ?? undefined })
  ).map(({ role, text }) => ({ role, text }));

  let plan: PlanningOutput;
  let attempts: number;
  try {
    const input = buildPlanningInput({ conversation: chat, sites: await store.listSites(), profile: user.profile });
    const res = await callJson(await deps.llm(), { system: PLANNING_SYSTEM_PROMPT, input, schema: PlanningOutputSchema });
    plan = res.data;
    attempts = res.attempts;
  } catch (err) {
    deps.log.error("planning failed", { conversationId, message: errorMessage(err) });
    const ctx = makeCtx(conversationId, null, conversation.language, user.profile);
    await sayToUser(deps, ctx, renderExtraTemplate("error", conversation.language));
    return;
  }
  deps.log.info("plan", { conversationId, status: plan.status, attempts });

  await store.setConversationLanguage(conversationId, plan.language, isoNow(deps));
  const ctx = makeCtx(conversationId, null, plan.language, user.profile);
  if (plan.status !== "ready") {
    await sayToUser(deps, ctx, plan.message_to_user);
    return;
  }

  let missing = missingFields(plan.fields_needed, user.profile);
  if (missing.length > 0) {
    const profile = await saveDetailsFromChat(deps, user.userId, chat, missing);
    if (profile) missing = missingFields(plan.fields_needed, profile);
  }
  if (missing.length > 0) {
    await sayToUser(deps, ctx, needDetailsText(missing, plan.language));
    return;
  }

  const job = await createJob(deps, conversation, user.userId, plan);
  if (!(await store.claimConversation(conversationId, job.jobId, isoNow(deps)))) {
    // Another message started a job on this conversation first.
    const now = isoNow(deps);
    await store.updateJob(
      job.jobId,
      { status: "ABORTED", failure: { code: "SUPERSEDED", reason: "Another job claimed the conversation first" } },
      now,
      ["QUEUED"],
    );
    await sayToUser(deps, ctx, renderUserTemplate("holding", plan.language));
    return;
  }
  await logEvent(deps, job.jobId, "router", "PLAN", plan.goal, {
    task_type: plan.task_type,
    site_id: plan.site_id,
    flow: plan.flow,
    fields_needed: plan.fields_needed,
    attempts,
  });

  if ((await tryStartJob(deps, job.jobId)) === "busy") {
    await logEvent(deps, job.jobId, "system", "QUEUED", "Waiting for the job that holds the Instinct lock");
    await sayToUser(deps, { ...ctx, jobId: job.jobId }, renderExtraTemplate("queued", plan.language));
  }
}

async function createJob(
  deps: EngineDeps,
  conversation: ConversationRecord,
  userId: string,
  plan: PlanningOutput,
): Promise<JobRecord> {
  const now = isoNow(deps);
  for (let i = 0; i < JOB_ID_TRIES; i++) {
    const job: JobRecord = {
      jobId: newJobId(),
      conversationId: conversation.conversationId,
      userId,
      status: "QUEUED",
      plan,
      pending: null,
      counters: { routerExchanges: 0, helpCount: 0, retryCount: 0 },
      screenshots: [],
      result: null,
      failure: null,
      stagesSent: [],
      chatStartSk: conversation.contextStartSk,
      sentAt: null,
      lastInstinctAt: null,
      lastUserAt: null,
      lastStageAt: null,
      verifyingSince: null,
      createdAt: now,
      updatedAt: now,
    };
    if (await deps.store.createJob(job)) return job;
  }
  throw new Error(`Could not create a unique job id in ${JOB_ID_TRIES} tries`);
}
