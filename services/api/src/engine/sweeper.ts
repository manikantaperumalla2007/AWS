// sweeper Lambda (Section 5.7), every minute: stale lock, timeouts, delayed
// verification, the "slow" stage, then the queue.

import { LIMITS, renderExtraTemplate, renderUserTemplate, type JobRecord } from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { ctxForJob, isTerminal, isoNow, msSince } from "./context.js";
import { latestEvent } from "./inbound.js";
import { endJob, startNextQueued } from "./jobs.js";
import { logEvent, sendStage, step } from "./say.js";
import { runSupervisor } from "./supervisor.js";

/** A QUEUED job only holds the lock for the moment between acquiring it and sending its task. */
const STALE_QUEUED_LOCK_MS = 2 * 60_000;
/** Sweeper supervisor attempts for a VERIFYING job before it is ended. */
const MAX_VERIFY_ATTEMPTS = 3;

export async function sweep(deps: EngineDeps): Promise<void> {
  await step(deps, null, "sweep active job", () => checkActiveJob(deps));
  await step(deps, null, "sweep queue", () => startNextQueued(deps));
}

async function checkActiveJob(deps: EngineDeps): Promise<void> {
  const { store } = deps;
  const holder = await store.getLockHolder();
  if (!holder) return;
  const job = await store.getJob(holder);

  const stale = !job || isTerminal(job.status) || (job.status === "QUEUED" && msSince(deps, job.updatedAt) > STALE_QUEUED_LOCK_MS);
  if (stale) {
    if ((await store.releaseLock(holder, isoNow(deps))) && job) {
      await logEvent(deps, holder, "system", "LOCK_RELEASED", `Released a stale lock (job ${job.status})`, { stale: true });
    }
    deps.log.warn("sweeper released a stale lock", { jobId: holder, status: job?.status ?? null });
    return;
  }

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

async function checkRunning(deps: EngineDeps, job: JobRecord): Promise<void> {
  const since = job.sentAt ?? job.createdAt;
  if (msSince(deps, job.lastInstinctAt ?? since) > LIMITS.instinctSilenceMs) {
    const reason = "No reply from the website agent for 10 minutes";
    await logEvent(deps, job.jobId, "system", "TIMEOUT", reason, { code: "TIMEOUT" });
    const ctx = await ctxForJob(deps, job);
    await endJob(deps, job, "FAILED", {
      failure: { code: "TIMEOUT", reason },
      toUser: renderExtraTemplate("timeout_instinct", ctx.language),
      stopInstinct: true,
    });
    return;
  }
  if (job.status === "RUNNING" && !job.stagesSent.includes("slow") && msSince(deps, job.lastStageAt ?? since) >= LIMITS.slowStageMs) {
    await sendStage(deps, await ctxForJob(deps, job), job.jobId, "slow");
  }
}

async function checkWaiting(deps: EngineDeps, job: JobRecord): Promise<void> {
  if (msSince(deps, job.pending?.askedAt ?? job.updatedAt) <= LIMITS.waitingUserMs) return;
  const reason = "No reply from the user for 15 minutes";
  await logEvent(deps, job.jobId, "system", "TIMEOUT", reason, { code: "USER_TIMEOUT", pendingType: job.pending?.type ?? null });
  const ctx = await ctxForJob(deps, job);
  await endJob(deps, job, "FAILED", {
    failure: { code: "USER_TIMEOUT", reason },
    toUser: renderUserTemplate("timeout_user", ctx.language),
    stopInstinct: true,
  });
}

/** DONE arrived but its screenshots didn't (or the supervisor failed): verify with what there is. */
async function checkVerifying(deps: EngineDeps, job: JobRecord): Promise<void> {
  if (msSince(deps, job.verifyingSince ?? job.updatedAt) < LIMITS.verifyingWaitMs) return;
  const attempts = await deps.store.incrementCounter(job.jobId, "retryCount", isoNow(deps));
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
  });
}
