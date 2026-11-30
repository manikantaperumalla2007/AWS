// Job lifecycle around the global Instinct lock: sending to Instinct,
// starting a job, ending one, and starting the next queued job.

import {
  renderExtraTemplate,
  renderInstinctTask,
  type EventSource,
  type JobRecord,
  type OutboundKind,
} from "@govagent/shared";
import type { EngineDeps, JobPatch } from "../lib/ports.js";
import { NON_TERMINAL_STATUSES, ctxForJob, errorMessage, isoNow, msSince } from "./context.js";
import { needDetailsText } from "./details.js";
import { logError, logEvent, sayToUser, sendStage, step } from "./say.js";

const STOP_MESSAGE = "Please stop this job.";

/** A QUEUED job its conversation doesn't point at yet may still be being claimed by its creator. */
const CLAIM_GRACE_MS = 60_000;

/** Shape of newJobId() ids ("J" + 5 of 23456789ABCDEFGHJKMNPQRSTUVWXYZ). */
const JOB_ID_SHAPE = /^J[2-9A-HJ-NP-Z]{5}$/;

/**
 * The job folder of a screenshot key ("jobs/<jobId>/<file>"). The bridge files each
 * image under the job it last sent a message for, so the folder says which job's
 * messages Instinct had when it sent the image. null for any other key.
 */
export function screenshotJobId(s3Key: string): string | null {
  return /^jobs\/([^/]+)\//.exec(s3Key)?.[1] ?? null;
}

/** False for folders that name no job, e.g. the bridge's "UNASSIGNED" before its first send. */
export function looksLikeJobId(id: string): boolean {
  return JOB_ID_SHAPE.test(id);
}

/** True if the screenshot was filed under a different job: it is that job's, never this one's. */
function isOtherJobsScreenshot(jobId: string, s3Key: string): boolean {
  const folder = screenshotJobId(s3Key);
  return folder !== null && folder !== jobId && looksLikeJobId(folder);
}

interface EventLog {
  from: EventSource;
  kind: string;
  /** Never the filled text: a {{field}} template or a hidden form. */
  text: string;
  meta?: Record<string, unknown>;
}

/**
 * Queues a WhatsApp text for Instinct, then logs `log` (never the text itself when it holds values).
 * Throws only if the message was not queued: what follows a successful send is best-effort.
 */
export async function sendToInstinct(
  deps: EngineDeps,
  jobId: string,
  kind: OutboundKind,
  text: string,
  log: EventLog,
): Promise<void> {
  const now = isoNow(deps);
  await deps.outbound.send({ v: 1, jobId, kind, text, createdAt: now });
  deps.log.info("sent to instinct", { jobId, kind });
  // Restarts the sweeper's silence clock: Instinct can't answer before it gets this
  // (e.g. an OTP the user took 11 minutes to send).
  await afterSend(deps, jobId, kind, "lastSentAt", () => deps.store.updateJob(jobId, { lastSentAt: now }, now));
  await afterSend(deps, jobId, kind, "event log", () => logEvent(deps, jobId, log.from, log.kind, log.text, log.meta));
}

async function afterSend(deps: EngineDeps, jobId: string, kind: OutboundKind, what: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    deps.log.warn("sent to instinct, but could not record it", { jobId, kind, what, message: errorMessage(err) });
  }
}

/**
 * started: task sent. ended: the job could not start and was ended (lock released).
 * busy: another job holds the lock. skipped: the job is no longer QUEUED.
 */
type StartResult = "started" | "ended" | "busy" | "skipped";

export async function tryStartJob(deps: EngineDeps, jobId: string): Promise<StartResult> {
  const { store } = deps;
  const job = await store.getJob(jobId);
  if (!job || job.status !== "QUEUED") return "skipped";
  // Touch the job first: the sweeper treats a QUEUED lock holder untouched for 2 minutes
  // as a crashed start, and a job queued long ago must not look like one while it starts.
  if (!(await store.updateJob(jobId, {}, isoNow(deps), ["QUEUED"]))) return "skipped";
  if (!(await store.acquireLock(jobId, isoNow(deps)))) return "busy";
  await logEvent(deps, jobId, "system", "LOCK_ACQUIRED", "Took the Instinct lock");

  // Re-read the profile: it may have changed while the job was queued.
  const ctx = await ctxForJob(deps, job);
  const task = renderInstinctTask(jobId, job.plan, ctx.profile, { guest: job.guest === true });
  if (task.missing.length > 0) {
    const ended = await endJob(deps, job, "FAILED", {
      failure: { code: "MISSING_DETAILS", reason: `Missing profile fields: ${task.missing.join(", ")}` },
      toUser: needDetailsText(task.missing, ctx.language),
      // Keep the chat context so the user's answer re-plans the same request.
      keepChatContext: true,
      startNext: false,
    });
    // Another invocation ended the job first, so endJob did nothing: free the lock taken above.
    if (!ended) await store.releaseLock(jobId, isoNow(deps));
    return "ended";
  }

  const now = isoNow(deps);
  const sent = await store.updateJob(jobId, { status: "SENT", sentAt: now }, now, ["QUEUED"]);
  if (!sent) {
    if (await store.releaseLock(jobId, isoNow(deps))) {
      await logEvent(deps, jobId, "system", "LOCK_RELEASED", "Released the lock: the job was no longer queued");
    }
    return "skipped";
  }

  try {
    // The template keeps {{field}} placeholders; masking hides profile values the planner copied into goal/free_text.
    await sendToInstinct(deps, jobId, "TASK", task.message, { from: "system", kind: "TASK_SENT", text: ctx.mask(task.template) });
  } catch (err) {
    await logError(deps, jobId, "send task", err);
    await endJob(deps, sent, "FAILED", {
      failure: { code: "SEND_FAILED", reason: "Could not queue the task message" },
      toUser: renderExtraTemplate("error", ctx.language),
      // The error message invites a retry: keep the request in the planning context.
      keepChatContext: true,
      startNext: false,
    });
    return "ended";
  }
  await step(deps, jobId, "stage started", () => sendStage(deps, ctx, jobId, "started"));
  return "started";
}

type EndStatus = "DONE" | "FAILED" | "ABORTED";

interface EndJobOptions {
  toUser?: string;
  /** Saved instead of leak_fallback if toUser is blocked by the leak check. */
  fallbackToUser?: string;
  /** Screenshots for the final message; keys filed under another job are dropped. */
  attachments?: string[];
  failure?: { code: string; reason: string };
  result?: Record<string, unknown>;
  /**
   * Send Instinct "Please stop this job." The lock is then kept (drained) instead of
   * released: Instinct may still answer the stop or finish this job, and those messages
   * must not reach the next job. The sweeper releases it once Instinct is quiet, or
   * after a few minutes if it never is.
   */
  stopInstinct?: boolean;
  /** Also log the saved user message as this event (e.g. FINAL_TO_USER), before the lock is released. */
  logAs?: { from: EventSource; kind: string };
  /** Leave the conversation's contextStartSk as is, so planning still sees this request. */
  keepChatContext?: boolean;
  /** false when the caller is already working through the queue. */
  startNext?: boolean;
}

/** Ends a job. Returns false if another invocation ended it first (nothing else is done then). */
export async function endJob(
  deps: EngineDeps,
  job: JobRecord,
  status: EndStatus,
  opts: EndJobOptions = {},
): Promise<boolean> {
  const { store } = deps;
  const { jobId, conversationId } = job;
  const now = isoNow(deps);
  const patch: JobPatch = {
    status,
    pending: null,
    endedAt: now,
    ...(opts.stopInstinct ? { stopSentAt: now } : {}),
    ...(opts.failure ? { failure: opts.failure } : {}),
    ...(opts.result ? { result: opts.result } : {}),
  };
  const ended = await store.updateJob(jobId, patch, now, NON_TERMINAL_STATUSES);
  if (!ended) return false;
  deps.log.info("job ended", { jobId, status, code: opts.failure?.code });

  if (opts.stopInstinct) {
    await step(deps, jobId, "stop instinct", () =>
      sendToInstinct(deps, jobId, "STOP", STOP_MESSAGE, { from: "system", kind: "STOP_SENT", text: STOP_MESSAGE }),
    );
  }

  let finalSk: string | undefined;
  const toUser = opts.toUser;
  if (toUser) {
    await step(deps, jobId, "final message", async () => {
      const ctx = await ctxForJob(deps, ended);
      const attachments = (opts.attachments ?? []).filter((key) => !isOtherJobsScreenshot(jobId, key));
      const saved = await sayToUser(deps, ctx, toUser, attachments, { fallback: opts.fallbackToUser });
      finalSk = saved.sk;
      if (opts.logAs) await logEvent(deps, jobId, opts.logAs.from, opts.logAs.kind, saved.text, { status });
    });
  }

  if (!opts.stopInstinct && (await store.releaseLock(jobId, isoNow(deps)))) {
    await logEvent(deps, jobId, "system", "LOCK_RELEASED", `Released the Instinct lock (job ${status})`);
  }
  const contextStartSk = opts.keepChatContext
    ? undefined
    : (finalSk ?? (await store.lastMessages(conversationId, 1))[0]?.sk);
  await store.releaseConversation(conversationId, jobId, contextStartSk, isoNow(deps));

  // After a stop the lock is draining: the sweeper starts the next job once it is released.
  if (!opts.stopInstinct && opts.startNext !== false) {
    await step(deps, null, "start next queued", () => startNextQueued(deps));
  }
  return true;
}

/** While the lock is free, starts the oldest QUEUED job whose conversation still points at it. */
export async function startNextQueued(deps: EngineDeps): Promise<void> {
  const { store } = deps;
  const tried = new Set<string>(); // the byStatus index is eventually consistent: try each job once
  for (;;) {
    if (await store.getLockHolder()) return;
    // The owner's jobs go first; guests wait behind them (Array.sort is stable, so oldest first within each).
    const queued = (await store.jobsByStatus("QUEUED", 25)).sort((a, b) => Number(a.guest === true) - Number(b.guest === true));
    const next = queued.find((j) => !tried.has(j.jobId));
    if (!next) return;
    tried.add(next.jobId);

    const conversation = await store.getConversation(next.conversationId);
    if (conversation?.activeJobId !== next.jobId) {
      if (msSince(deps, next.createdAt) >= CLAIM_GRACE_MS) {
        await endJob(deps, next, "ABORTED", {
          failure: { code: "SUPERSEDED", reason: "The conversation no longer points at this job" },
          startNext: false,
        });
      }
      continue;
    }
    const result = await tryStartJob(deps, next.jobId);
    if (result === "started" || result === "busy") return;
  }
}
