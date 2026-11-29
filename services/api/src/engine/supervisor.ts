// Router supervisor mode (Section 5.3, Appendix C): build the input, call
// the LLM, enforce the code limits, apply the action.

import {
  ACTIVE_JOB_STATUSES,
  LIMITS,
  SUPERVISOR_SYSTEM_PROMPT,
  SupervisorOutputSchema,
  buildSupervisorInput,
  callJson,
  fillPlaceholders,
  renderExtraTemplate,
  type ChatLine,
  type EventSource,
  type JobEventRecord,
  type JobRecord,
  type SupervisorOutput,
} from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { ctxForJob, isActive, isoNow, type Ctx } from "./context.js";
import { needDetailsText } from "./details.js";
import { endJob, sendToInstinct } from "./jobs.js";
import { logError, logEvent, sayToUser, screenForUser } from "./say.js";

/** FAILED codes the supervisor may retry once (Appendix C). */
const RETRYABLE_FAILURES = ["SITE_DOWN", "UNKNOWN"];

const HIDDEN_TEXT = "[handled by code, not shown]";

/** True while the user is being asked for an OTP, captcha or consent: their reply must stay code-handled. */
function waitingOnCode(job: JobRecord): boolean {
  return job.status === "WAITING_USER" && job.pending !== null && job.pending.type !== "ROUTER_QUESTION";
}

/**
 * The job's chat as the LLM may see it: messages since the job's chat start,
 * OTP/captcha/consent prompts and the user's replies hidden, profile values masked.
 */
export async function jobChat(deps: EngineDeps, job: JobRecord, ctx: Ctx, events: JobEventRecord[]): Promise<ChatLine[]> {
  const messages = await deps.store.lastMessages(job.conversationId, LIMITS.supervisorChatMessages, {
    afterSk: job.chatStartSk ?? undefined,
  });
  // Code-handled prompts (PROMPTED) and the user's replies to them (USER_REPLY).
  const codeSks = new Set(
    events
      .filter((e) => e.meta["sensitive"] === true)
      .map((e) => e.meta["messageSk"])
      .filter((sk): sk is string => typeof sk === "string"),
  );
  // A reply to the open prompt may not be logged as USER_REPLY yet.
  const openPromptAt = waitingOnCode(job) ? job.pending!.askedAt : null;
  return messages.map((m) => {
    const hide = codeSks.has(m.sk) || (m.role === "user" && openPromptAt !== null && m.sk > openPromptAt);
    return { role: m.role, text: hide ? HIDDEN_TEXT : ctx.mask(m.text) };
  });
}

export async function runSupervisor(deps: EngineDeps, jobId: string, latest: JobEventRecord): Promise<void> {
  const job = await deps.store.getJob(jobId);
  if (!job || !isActive(job.status)) return;
  const ctx = await ctxForJob(deps, job);

  let decision: SupervisorOutput;
  let attempts: number;
  try {
    const events = await deps.store.listEvents(jobId);
    const input = buildSupervisorInput({
      plan: job.plan,
      language: ctx.language ?? "en",
      chat: await jobChat(deps, job, ctx, events),
      jobEvents: events,
      profile: ctx.profile,
      counters: job.counters,
      screenshotsCount: job.screenshots.length,
      latestEvent: latest,
    });
    const res = await callJson(await deps.llm(), { system: SUPERVISOR_SYSTEM_PROMPT, input, schema: SupervisorOutputSchema });
    decision = res.data;
    attempts = res.attempts;
  } catch (err) {
    // The job stays as it is: a DONE is retried by the sweeper, anything else times out if Instinct waits forever.
    await logError(deps, jobId, "supervisor", err);
    return;
  }

  const forced = decision.action === "reply_to_agent" && job.counters.routerExchanges >= LIMITS.maxRouterExchanges;
  await logEvent(deps, jobId, "router", "SUPERVISOR", decision.reason, {
    action: decision.action,
    verified: decision.verified,
    attempts,
    ...(forced ? { forced: true } : {}),
  });
  deps.log.info("supervisor decision", { jobId, action: decision.action, attempts, forced, latest: latest.kind });

  if (forced) {
    await logEvent(
      deps,
      jobId,
      "system",
      "LIMIT_FORCED",
      `${LIMITS.maxRouterExchanges} router exchanges reached: asking the user instead of replying`,
      { limit: "routerExchanges", value: job.counters.routerExchanges },
    );
    await askUser(deps, ctx, jobId, renderExtraTemplate("stuck", ctx.language), "system");
    return;
  }

  switch (decision.action) {
    case "reply_to_agent":
      return replyToAgent(deps, ctx, jobId, decision.to_agent, latest);
    case "ask_user":
      return askUser(deps, ctx, jobId, decision.to_user, "router");
    case "final_to_user":
      return finalToUser(deps, jobId, decision, latest);
    case "abort": {
      const fresh = await deps.store.getJob(jobId);
      if (fresh) {
        await endJob(deps, fresh, "ABORTED", {
          toUser: decision.to_user,
          stopInstinct: true,
          logAs: { from: "router", kind: "ABORT" },
        });
      }
      return;
    }
    case "none":
      return; // already logged as SUPERVISOR
  }
}

async function replyToAgent(deps: EngineDeps, ctx: Ctx, jobId: string, toAgent: string, latest: JobEventRecord): Promise<void> {
  const { store } = deps;
  const filled = fillPlaceholders(toAgent, ctx.profile);
  if (filled.missing.length > 0) {
    // Never send a half-filled reply: ask the user for the details first.
    await askUser(deps, ctx, jobId, needDetailsText(filled.missing, ctx.language), "system", {
      missingFields: filled.missing,
    });
    return;
  }
  await sendToInstinct(deps, jobId, "REPLY", filled.text, { from: "router", kind: "REPLY_TO_AGENT", text: toAgent });
  const now = isoNow(deps);
  await store.incrementCounter(jobId, "routerExchanges", now);
  if (latest.kind === "FAILED" && RETRYABLE_FAILURES.includes(String(latest.meta["code"]))) {
    await store.incrementCounter(jobId, "retryCount", now);
  }
  // Instinct is working again. An open OTP/captcha/consent prompt stays open.
  const job = await store.getJob(jobId);
  if (job?.status === "VERIFYING") {
    await store.updateJob(jobId, { status: "RUNNING", verifyingSince: null }, now, ["VERIFYING"]);
  } else if (job?.status === "WAITING_USER" && !waitingOnCode(job)) {
    await store.updateJob(jobId, { status: "RUNNING", pending: null }, now, ["WAITING_USER"]);
  }
}

async function askUser(
  deps: EngineDeps,
  ctx: Ctx,
  jobId: string,
  text: string,
  from: EventSource,
  meta: Record<string, unknown> = {},
): Promise<void> {
  const { store } = deps;
  const job = await store.getJob(jobId);
  if (!job || !isActive(job.status)) return;
  if (waitingOnCode(job)) {
    // One question at a time, and the user's next message must reach the
    // OTP/captcha/consent handler, never the LLM. Logged, not sent.
    await logEvent(deps, jobId, from, "ASK_USER", ctx.mask(text), { ...meta, notSent: `waiting for ${job.pending!.type}` });
    return;
  }
  const now = isoNow(deps);
  const pending = { type: "ROUTER_QUESTION" as const, promptToUser: screenForUser(text, ctx.language).text, askedAt: now };
  // Pending is set before the question is shown, so a quick answer is never mistaken for chatter.
  if (!(await store.updateJob(jobId, { status: "WAITING_USER", pending }, now, ACTIVE_JOB_STATUSES))) return;
  const saved = await sayToUser(deps, ctx, text);
  await logEvent(deps, jobId, from, "ASK_USER", saved.text, meta);
}

async function finalToUser(deps: EngineDeps, jobId: string, decision: SupervisorOutput, latest: JobEventRecord): Promise<void> {
  const job = await deps.store.getJob(jobId);
  if (!job) return;
  const failed = !decision.verified && latest.kind === "FAILED";
  await endJob(deps, job, failed ? "FAILED" : "DONE", {
    toUser: decision.to_user,
    attachments: job.screenshots,
    ...(failed
      ? { failure: { code: String(latest.meta["code"] ?? "UNKNOWN"), reason: String(latest.meta["reason"] ?? "") } }
      : {}),
    logAs: { from: "router", kind: "FINAL_TO_USER" },
  });
}
