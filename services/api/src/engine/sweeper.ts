// sweeper Lambda (Section 5.7), every minute: the lock (stale, or draining
// after a stop), timeouts, delayed verification, failed supervisor calls,
// held captcha prompts, the "slow" stage, then the queue.

import { LIMITS, renderExtraTemplate, renderUserTemplate, type JobRecord, GUEST_WAITING_USER_MS } from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { ctxForJob, isTerminal, isoNow, msSince, sortKeyTime } from "./context.js";
import { latestEvent, showHeldCaptcha } from "./inbound.js";
import { endJob, startNextQueued } from "./jobs.js";
import { logEvent, sendStage, step } from "./say.js";
import { runSupervisor } from "./supervisor.js";

/** A QUEUED job only holds the lock for the moment between acquiring it and sending its task. */
const STALE_QUEUED_LOCK_MS = 2 * 60_000;
/** An ended job keeps the lock until Instinct has been quiet this long (its answer to the stop, a late result)... */
const DRAIN_QUIET_MS = 60_000;
/** ...but no longer than this after it ended: an Instinct that keeps talking must not hold up the queue. */
const DRAIN_MAX_MS = 5 * 60_000;
/** Sweeper supervisor attempts for a VERIFYING job before it is ended. */
const MAX_VERIFY_ATTEMPTS = 3;
/** A supervisor call that failed on an Instinct event is retried after this long... */
const DECISION_RETRY_MS = 60_000;
/** ...until this many calls have failed on it. */
const MAX_DECISION_ATTEMPTS = 3;
/** A captcha question whose image hasn't come after this long is shown without it. */
const CAPTCHA_IMAGE_WAIT_MS = 45_000;
/** How far back to look for the messages of a job whose conversation was never released. */
const RELEASE_LOOKBACK_MESSAGES = 50;

export async function sweep(deps: EngineDeps): Promise<void> {
  await step(deps, null, "sweep active job", () => checkActiveJob(deps));
  await step(deps, null, "sweep queue", () => startNextQueued(deps));
}

async function checkActiveJob(deps: EngineDeps): Promise<void> {
  const { store } = deps;
  const holder = await store.getLockHolder();
  if (!holder) return;
  const job = await store.getJob(holder);

  if (!job || (job.status === "QUEUED" && msSince(deps, job.updatedAt) > STALE_QUEUED_LOCK_MS)) {
    if (await store.releaseLock(holder, isoNow(deps))) {
      if (job) await logEvent(deps, holder, "system", "LOCK_RELEASED", `Released a stale lock (job ${job.status})`, { stale: true });
      deps.log.warn("sweeper released a stale lock", { jobId: holder, status: job?.status ?? null });
    }
    return;
  }
  if (isTerminal(job.status)) return releaseEnded(deps, job);
  if (job.pendingDecision && (await retryDecision(deps, job))) return;

  switch (job.status) {
    case "SENT":
    case "RUNNING":
      return checkRunning(deps, job);
    case "WAITING_USER":
      return checkWaiting(deps, job);
    case "VERIFYING":
      return checkVerifying(deps, job);
    default:
      return;
  }
}

/** The latest of some ISO times (missing ones ignored). */
function latest(base: string, ...others: Array<string | null | undefined>): string {
  return others.reduce<string>((a, b) => (b && Date.parse(b) > Date.parse(a) ? b : a), base);
}

/**
 * An ended job that still holds the lock: after a stop the lock drains until Instinct
 * has been quiet for a minute (at most five minutes), so its late messages don't reach
 * the next job. Also covers an endJob that died before releasing the lock or the conversation.
 */
async function releaseEnded(deps: EngineDeps, job: JobRecord): Promise<void> {
  const { store } = deps;
  const endedAt = job.endedAt ?? job.updatedAt;
  const quiet = msSince(deps, latest(endedAt, job.lastInstinctAt)) >= DRAIN_QUIET_MS;
  if (!quiet && msSince(deps, endedAt) < DRAIN_MAX_MS) return;
  if (await store.releaseLock(job.jobId, isoNow(deps))) {
    if (!job.stopSentAt) {
      await logEvent(deps, job.jobId, "system", "LOCK_RELEASED", `Released a stale lock (job ${job.status})`, { stale: true });
      deps.log.warn("sweeper released a stale lock", { jobId: job.jobId, status: job.status });
    } else {
      const why = quiet ? "Instinct went quiet after the stop" : "Instinct was still sending long after the stop";
      await logEvent(deps, job.jobId, "system", "LOCK_RELEASED", `Released the Instinct lock: ${why}`, {
        drained: true,
        ...(quiet ? {} : { capped: true }),
      });
      if (!quiet) deps.log.warn("sweeper stopped waiting for Instinct to go quiet", { jobId: job.jobId });
    }
  }

  const conversation = await store.getConversation(job.conversationId);
  if (conversation?.activeJobId !== job.jobId) return;
  // Planning starts after this job's messages (incl. an OTP the user typed), not before them.
  const endedAtMs = Date.parse(endedAt);
  const last = (await store.lastMessages(job.conversationId, RELEASE_LOOKBACK_MESSAGES))
    .filter((m) => m.jobId === job.jobId || sortKeyTime(m.sk) <= endedAtMs)
    .at(-1);
  await store.releaseConversation(job.conversationId, job.jobId, last?.sk, isoNow(deps));
}

/**
 * The supervisor call on an Instinct event failed (e.g. a rate limit) and Instinct is
 * waiting for an answer: try again, a bounded number of times. True if it acted.
 */
async function retryDecision(deps: EngineDeps, job: JobRecord): Promise<boolean> {
  const decision = job.pendingDecision!;
  if (msSince(deps, decision.since) < DECISION_RETRY_MS) return false;
  if (decision.attempts >= MAX_DECISION_ATTEMPTS) {
    const reason = `The supervisor failed ${decision.attempts} times on the same message`;
    await logEvent(deps, job.jobId, "system", "SUPERVISOR_FAILED", reason, { eventSk: decision.eventSk, attempts: decision.attempts });
    const ctx = await ctxForJob(deps, job);
    await endJob(deps, job, "FAILED", {
      failure: { code: "SUPERVISOR_FAILED", reason },
      toUser: renderExtraTemplate("error", ctx.language),
      stopInstinct: true,
      keepChatContext: true,
    });
    return true;
  }
  const event = (await deps.store.listEvents(job.jobId)).find((e) => e.sk === decision.eventSk);
  if (!event) {
    await deps.store.updateJob(job.jobId, { pendingDecision: null }, isoNow(deps));
    return false;
  }
  await runSupervisor(deps, job.jobId, event);
  return true;
}

async function checkRunning(deps: EngineDeps, job: JobRecord): Promise<void> {
  const since = job.sentAt ?? job.createdAt;
  // Silence counts from the last message either way: Instinct can't answer before it
  // gets an OTP the user took 11 minutes to send.
  if (msSince(deps, latest(since, job.lastInstinctAt, job.lastSentAt)) > LIMITS.instinctSilenceMs) {
    const reason = "No reply from the website agent for 10 minutes";
    await logEvent(deps, job.jobId, "system", "TIMEOUT", reason, { code: "TIMEOUT" });
    const ctx = await ctxForJob(deps, job);
    await endJob(deps, job, "FAILED", {
      failure: { code: "TIMEOUT", reason },
      toUser: renderExtraTemplate("timeout_instinct", ctx.language),
      stopInstinct: true,
      // The message invites a retry: keep the request in the planning context.
      keepChatContext: true,
    });
    return;
  }
  const lastProgress = latest(since, job.lastStageAt, job.lastUserAt, job.lastSentAt);
  if (job.status === "RUNNING" && !job.stagesSent.includes("slow") && msSince(deps, lastProgress) >= LIMITS.slowStageMs) {
    await sendStage(deps, await ctxForJob(deps, job), job.jobId, "slow");
  }
}

async function checkWaiting(deps: EngineDeps, job: JobRecord): Promise<void> {
  const pending = job.pending;
  if (pending?.type === "CAPTCHA" && pending.needsImage) {
    // Nothing has been asked yet: don't let the user wait for an image that may never come.
    if (msSince(deps, pending.askedAt) >= CAPTCHA_IMAGE_WAIT_MS) await showHeldCaptcha(deps, job);
    return;
  }
  const waitMs = job.guest === true ? GUEST_WAITING_USER_MS : LIMITS.waitingUserMs;
  if (msSince(deps, pending?.askedAt ?? job.updatedAt) <= waitMs) return;
  const reason = `No reply from the user for ${Math.round(waitMs / 60_000)} minutes`;
  await logEvent(deps, job.jobId, "system", "TIMEOUT", reason, { code: "USER_TIMEOUT", pendingType: pending?.type ?? null });
  const ctx = await ctxForJob(deps, job);
  await endJob(deps, job, "FAILED", {
    failure: { code: "USER_TIMEOUT", reason },
    toUser: renderUserTemplate("timeout_user", ctx.language),
    stopInstinct: true,
    keepChatContext: true,
  });
}

/** DONE arrived but its screenshots didn't (or the supervisor failed): verify with what there is. */
async function checkVerifying(deps: EngineDeps, job: JobRecord): Promise<void> {
  if (msSince(deps, job.verifyingSince ?? job.updatedAt) < LIMITS.verifyingWaitMs) return;
  // Its own counter: retryCount is the supervisor's one retry after a FAILED (Appendix C).
  const attempts = await deps.store.incrementCounter(job.jobId, "verifyAttempts", isoNow(deps));
  const done = await latestEvent(deps, job.jobId, "DONE");
  if (done && attempts <= MAX_VERIFY_ATTEMPTS) {
    await runSupervisor(deps, job.jobId, done);
    return;
  }
  const ctx = await ctxForJob(deps, job);
  await endJob(deps, job, "FAILED", {
    failure: { code: "VERIFY_FAILED", reason: `Could not verify the result after ${MAX_VERIFY_ATTEMPTS} attempts` },
    toUser: renderExtraTemplate("error", ctx.language),
    attachments: job.screenshots,
    keepChatContext: true,
  });
}
