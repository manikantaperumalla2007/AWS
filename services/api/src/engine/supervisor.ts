// Router supervisor mode (Section 5.3, Appendix C): build the input, call
// the LLM, enforce the code limits, apply the action.
//
// Several invocations can run the supervisor for one job at once (the sweeper,
// an arriving screenshot, the user's answer). A decision is applied only if the
// job is still in the status the LLM was shown: the status change is written
// first, conditionally, and nothing is sent to Instinct or the user if it fails.

import {
  ACTIVE_JOB_STATUSES,
  LIMITS,
  SUPERVISOR_SYSTEM_PROMPT,
  SupervisorOutputSchema,
  VAULT_PHRASE,
  buildSupervisorInput,
  callJson,
  fillPlaceholders,
  redactUserText,
  renderExtraTemplate,
  type ChatLine,
  type EventSource,
  type JobEventRecord,
  type JobRecord,
  type MessageRecord,
  type PlanningOutput,
  type SupervisorOutput,
} from "@govagent/shared";
import type { EngineDeps, JobPatch } from "../lib/ports.js";
import {
  codeHistory,
  ctxForJob,
  isActive,
  isoNow,
  nearCode,
  safeUserText,
  sortKeyTime,
  type CodeHistory,
  type Ctx,
} from "./context.js";
import { needDetailsText } from "./details.js";
import { endJob, sendToInstinct } from "./jobs.js";
import { maskDeep } from "./mask.js";
import { logError, logEvent, sayToUser, screenForUser, step } from "./say.js";

/** FAILED codes the supervisor may retry once (Appendix C). */
const RETRYABLE_FAILURES = ["SITE_DOWN", "UNKNOWN"];
/** Exchanges allowed after the user answers the forced "stuck" question with "keep trying". */
const KEEP_TRYING_EXCHANGES = 4;

const HIDDEN_TEXT = "[handled by code, not shown]";

/** True while the user is being asked for an OTP, captcha or consent: their reply must stay code-handled. */
function waitingOnCode(job: JobRecord): boolean {
  return job.status === "WAITING_USER" && job.pending !== null && job.pending.type !== "ROUTER_QUESTION";
}

/**
 * Chat as an LLM may see it: code-handled prompts and replies hidden, profile
 * values masked, vault-only IDs hidden in what the user typed, and one-time
 * codes too near an OTP/captcha prompt or forward. `codes: false` keeps codes
 * (the extractor needs ordinary values such as a meter number); user messages
 * after `hideUserAfter` (an open OTP/captcha/consent prompt) are hidden.
 */
export function chatForLlm(
  messages: readonly MessageRecord[],
  ctx: Ctx,
  history: CodeHistory,
  opts: { codes?: boolean; hideUserAfter?: string | null } = {},
): ChatLine[] {
  return messages.map((m) => {
    const afterPrompt = m.role === "user" && opts.hideUserAfter != null && m.sk > opts.hideUserAfter;
    if (history.hiddenSks.has(m.sk) || afterPrompt) return { role: m.role, text: HIDDEN_TEXT };
    if (m.role === "assistant") return { role: m.role, text: ctx.mask(m.text) };
    const codes = opts.codes !== false && nearCode(history, sortKeyTime(m.sk));
    return { role: m.role, text: safeUserText(ctx, m.text, codes) };
  });
}

/** The job's chat (since its chat start) as the supervisor, or with `codes: false` the extractor, may see it. */
export async function jobChat(
  deps: EngineDeps,
  job: JobRecord,
  ctx: Ctx,
  events: readonly JobEventRecord[],
  opts: { codes?: boolean } = {},
): Promise<ChatLine[]> {
  const messages = await deps.store.lastMessages(job.conversationId, LIMITS.supervisorChatMessages, {
    afterSk: job.chatStartSk ?? undefined,
  });
  // A reply to the open prompt may not be logged as USER_REPLY yet.
  const openPromptAt = waitingOnCode(job) ? job.pending!.askedAt : null;
  return chatForLlm(messages, ctx, codeHistory(job, events), { ...opts, hideUserAfter: openPromptAt });
}

/** What the user typed near an OTP/captcha prompt (even before it arrived) is shown with its codes hidden. */
function eventForLlm(e: JobEventRecord, history: CodeHistory): JobEventRecord {
  if (e.from !== "user" || e.meta["sensitive"] === true) return e;
  return { ...e, text: redactUserText(e.text, { codes: nearCode(history, sortKeyTime(e.sk)) }) };
}

export async function runSupervisor(deps: EngineDeps, jobId: string, latest: JobEventRecord): Promise<void> {
  const job = await deps.store.getJob(jobId);
  if (!job || !isActive(job.status)) return;
  const ctx = await ctxForJob(deps, job);

  let decision: SupervisorOutput;
  let attempts: number;
  let events: JobEventRecord[];
  try {
    events = await deps.store.listEvents(jobId);
    const history = codeHistory(job, events);
    const input = buildSupervisorInput({
      // The planner may have copied the user's words (and details) into goal / free_text.
      plan: maskDeep(job.plan, ctx.mask) as PlanningOutput,
      language: ctx.language ?? "en",
      chat: await jobChat(deps, job, ctx, events),
      jobEvents: events.map((e) => eventForLlm(e, history)),
      profile: ctx.profile,
      counters: job.counters,
      screenshotsCount: screenshotsToShow(job, latest),
      latestEvent: eventForLlm(latest, history),
    });
    const res = await callJson(await deps.llm(), { system: SUPERVISOR_SYSTEM_PROMPT, input, schema: SupervisorOutputSchema });
    decision = res.data;
    attempts = res.attempts;
  } catch (err) {
    await logError(deps, jobId, "supervisor", err);
    // A DONE stays VERIFYING and the sweeper verifies it again; anything else the
    // sweeper retries from pendingDecision (or Instinct would wait for nothing).
    if (latest.kind !== "DONE") await markPendingDecision(deps, job, latest);
    return;
  }
  await applyDecision(deps, ctx, job, events, latest, decision, attempts);
}

/**
 * Verifying a DONE, only screenshots that came with or after it count: an earlier
 * image (e.g. a captcha) must not pass for the confirmation screenshot.
 */
function screenshotsToShow(job: JobRecord, latest: JobEventRecord): number {
  const total = job.screenshots.length;
  if (latest.kind !== "DONE" && job.status !== "VERIFYING") return total;
  return Math.max(0, total - (job.screenshotsAtDone ?? 0));
}

/** Records the event whose supervisor call failed, for the sweeper to retry (bounded by attempts). */
async function markPendingDecision(deps: EngineDeps, job: JobRecord, latest: JobEventRecord): Promise<void> {
  const previous = job.pendingDecision;
  const now = isoNow(deps);
  const pendingDecision = {
    eventSk: latest.sk,
    since: now,
    attempts: (previous?.eventSk === latest.sk ? previous.attempts : 0) + 1,
  };
  await step(deps, job.jobId, "pending decision", () =>
    deps.store.updateJob(job.jobId, { pendingDecision }, now, ACTIVE_JOB_STATUSES),
  );
}

/** What a decision does once the job's status has been changed for it. */
type Effect =
  | { kind: "reply"; toAgent: string; filled: string }
  | { kind: "ask"; text: string; from: EventSource; meta: Record<string, unknown> }
  | { kind: "final" | "abort"; text: string }
  | { kind: "none" };

async function applyDecision(
  deps: EngineDeps,
  ctx: Ctx,
  job: JobRecord,
  events: readonly JobEventRecord[],
  latest: JobEventRecord,
  decision: SupervisorOutput,
  attempts: number,
): Promise<void> {
  const { store } = deps;
  const { jobId } = job;
  // The user told the forced "stuck" question to keep trying: allow a few more exchanges.
  const keepTrying = decision.action === "reply_to_agent" && answersForcedQuestion(events, latest);
  // Code-enforced limit (Section 5.3), whatever the LLM said.
  const forced =
    decision.action === "reply_to_agent" && !keepTrying && job.counters.routerExchanges >= LIMITS.maxRouterExchanges;
  const effect = effectOf(decision, ctx, forced, job.guest === true);

  const now = isoNow(deps);
  const current =
    effect.kind === "none" ? job : await store.updateJob(jobId, transition(job, effect, ctx, now, keepTrying), now, [job.status]);
  await logEvent(deps, jobId, "router", "SUPERVISOR", decision.reason, {
    action: decision.action,
    verified: decision.verified,
    attempts,
    ...(forced ? { forced: true } : {}),
    ...(keepTrying ? { keepTrying: true } : {}),
    // The job changed while the LLM was thinking (another run acted, or it ended): not applied.
    ...(current ? {} : { stale: true }),
  });
  deps.log.info("supervisor decision", { jobId, action: decision.action, attempts, forced, stale: !current, latest: latest.kind });
  if (!current) return;

  switch (effect.kind) {
    case "none":
      if (job.pendingDecision) {
        await step(deps, jobId, "clear pending decision", () => store.updateJob(jobId, { pendingDecision: null }, now));
      }
      return;
    case "reply":
      return replyToAgent(deps, ctx, jobId, effect, latest);
    case "ask":
      if (forced) {
        await logEvent(
          deps,
          jobId,
          "system",
          "LIMIT_FORCED",
          `${LIMITS.maxRouterExchanges} router exchanges reached: asking the user instead of replying`,
          { limit: "routerExchanges", value: job.counters.routerExchanges },
        );
      }
      return askUser(deps, ctx, current, effect);
    case "final":
      return finalToUser(deps, ctx, current, effect.text, decision.verified, events, latest);
    case "abort":
      await endJob(deps, current, "ABORTED", {
        toUser: effect.text,
        // If the leak check blocks the LLM's message, the user is still told the job stopped.
        fallbackToUser: renderExtraTemplate("final_failed", ctx.language),
        stopInstinct: true,
        logAs: { from: "router", kind: "ABORT" },
      });
      return;
  }
}

function effectOf(decision: SupervisorOutput, ctx: Ctx, forced: boolean, guest: boolean): Effect {
  if (forced) {
    return { kind: "ask", text: renderExtraTemplate("stuck", ctx.language), from: "system", meta: { forced: true } };
  }
  switch (decision.action) {
    case "reply_to_agent": {
      const filled = fillPlaceholders(decision.to_agent, ctx.profile);
      // A visitor's job never touches the vault (it holds the owner's IDs): stop instead.
      if (guest && (filled.vault.length > 0 || /\bvault\b/i.test(filled.text))) {
        return { kind: "abort", text: renderExtraTemplate("guest_lookup_only", ctx.language) };
      }
      // Never send a half-filled reply: ask the user for the details first.
      return filled.missing.length > 0
        ? {
            kind: "ask",
            text: needDetailsText(filled.missing, ctx.language),
            from: "system",
            meta: { missingFields: filled.missing },
          }
        : { kind: "reply", toAgent: decision.to_agent, filled: filled.text };
    }
    case "ask_user":
      return { kind: "ask", text: forUser(decision.to_user, ctx), from: "router", meta: {} };
    case "final_to_user":
      return { kind: "final", text: forUser(decision.to_user, ctx) };
    case "abort":
      return { kind: "abort", text: forUser(decision.to_user, ctx) };
    case "none":
      return { kind: "none" };
  }
}

/** The job change that goes with an effect; written only if the status is still the one the LLM saw. */
function transition(job: JobRecord, effect: Effect, ctx: Ctx, now: string, keepTrying: boolean): JobPatch {
  const patch: JobPatch = job.pendingDecision ? { pendingDecision: null } : {};
  if (effect.kind === "reply") {
    // Instinct is working again. A prompt or question to the user stays open: only their
    // answer closes it (handleReply does, before the supervisor sees the answer).
    if (job.status === "VERIFYING") {
      patch.status = "RUNNING";
      patch.verifyingSince = null;
    }
    if (keepTrying) patch.counters = { ...job.counters, routerExchanges: LIMITS.maxRouterExchanges - KEEP_TRYING_EXCHANGES };
  } else if (effect.kind === "ask" && !waitingOnCode(job)) {
    // Pending is set before the question is shown, so a quick answer is never mistaken for chatter.
    patch.status = "WAITING_USER";
    patch.pending = {
      type: "ROUTER_QUESTION",
      promptToUser: ctx.mask(screenForUser(effect.text, ctx.language).text),
      askedAt: now,
    };
  }
  return patch;
}

/**
 * The supervisor writes {{field}} for profile values (Appendix C). In a message for the
 * user they are filled with the user's own values; vault-only fields are dropped (their
 * values are never looked up). Unknown fields stay, so the leak check catches them.
 */
function forUser(text: string, ctx: Ctx): string {
  return fillPlaceholders(text, ctx.profile).text.split(VAULT_PHRASE).join("").replace(/ {2,}/g, " ").trim();
}

/** True if `latest` is the user's answer to the code-forced "stuck" question. */
function answersForcedQuestion(events: readonly JobEventRecord[], latest: JobEventRecord): boolean {
  if (latest.kind !== "USER_ANSWER") return false;
  const question = events.filter((e) => e.kind === "ASK_USER" && e.meta["notSent"] === undefined && e.sk < latest.sk).at(-1);
  return question?.meta["forced"] === true;
}

/** Instinct's latest word that it finished: its last DONE or FAILED event. */
function lastReport(events: readonly JobEventRecord[], latest: JobEventRecord): JobEventRecord | undefined {
  const all = events.some((e) => e.sk === latest.sk) ? events : [...events, latest];
  return all.filter((e) => e.from === "instinct" && (e.kind === "FAILED" || e.kind === "DONE")).at(-1);
}

async function replyToAgent(
  deps: EngineDeps,
  ctx: Ctx,
  jobId: string,
  effect: Extract<Effect, { kind: "reply" }>,
  latest: JobEventRecord,
): Promise<void> {
  const { store } = deps;
  await sendToInstinct(deps, jobId, "REPLY", effect.filled, { from: "router", kind: "REPLY_TO_AGENT", text: ctx.mask(effect.toAgent) });
  const now = isoNow(deps);
  await store.incrementCounter(jobId, "routerExchanges", now);
  if (latest.kind === "FAILED" && RETRYABLE_FAILURES.includes(String(latest.meta["code"]))) {
    await store.incrementCounter(jobId, "retryCount", now);
  }
}

async function askUser(deps: EngineDeps, ctx: Ctx, job: JobRecord, effect: Extract<Effect, { kind: "ask" }>): Promise<void> {
  if (waitingOnCode(job)) {
    // One question at a time, and the user's next message must reach the
    // OTP/captcha/consent handler, never the LLM. Logged, not sent.
    await logEvent(deps, job.jobId, effect.from, "ASK_USER", ctx.mask(effect.text), {
      ...effect.meta,
      notSent: `waiting for ${job.pending!.type}`,
    });
    return;
  }
  const saved = await sayToUser(deps, ctx, effect.text);
  await logEvent(deps, job.jobId, effect.from, "ASK_USER", saved.text, effect.meta);
}

async function finalToUser(
  deps: EngineDeps,
  ctx: Ctx,
  job: JobRecord,
  text: string,
  verified: boolean,
  events: readonly JobEventRecord[],
  latest: JobEventRecord,
): Promise<void> {
  const report = lastReport(events, latest);
  // FAILED if not verified and Instinct's last report was a failure (Section 5.3), even if the
  // user was asked about it first; a failure it got past (a later DONE) doesn't count.
  const failure = !verified && report?.kind === "FAILED" ? report : undefined;
  // Instinct has finished only if it said DONE or FAILED and was sent nothing since. Otherwise
  // (e.g. the user answered a question with "stop") it is still at work: stop it, and let the
  // lock drain so what it sends next can't reach another job.
  const finished = report !== undefined && !(job.lastSentAt && Date.parse(job.lastSentAt) > sortKeyTime(report.sk));
  const rawRef = job.result?.["reference_id"];
  const ref = typeof rawRef === "string" || typeof rawRef === "number" ? String(rawRef).replace(/[{}]/g, "").trim() : "";
  // If the leak check blocks the LLM's message, the user still gets the outcome, not "checking something".
  const fallback =
    failure || (!verified && !finished)
      ? renderExtraTemplate("final_failed", ctx.language)
      : ref
        ? renderExtraTemplate("final_done", ctx.language, { ref })
        : renderExtraTemplate("final_done_no_ref", ctx.language);
  await endJob(deps, job, failure ? "FAILED" : "DONE", {
    toUser: text,
    fallbackToUser: fallback,
    attachments: job.screenshots,
    stopInstinct: !finished,
    ...(failure
      ? {
          failure: { code: String(failure.meta["code"] ?? "UNKNOWN"), reason: String(failure.meta["reason"] ?? "") },
          // A failure invites a retry: keep the request in the planning context.
          keepChatContext: true,
        }
      : {}),
    logAs: { from: "router", kind: "FINAL_TO_USER" },
  });
}
