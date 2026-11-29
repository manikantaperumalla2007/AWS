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
import { NON_TERMINAL_STATUSES, ctxForJob, isoNow, msSince } from "./context.js";
import { needDetailsText } from "./details.js";
import { logError, logEvent, sayToUser, sendStage, step } from "./say.js";

const STOP_MESSAGE = "Please stop this job.";

/** A QUEUED job its conversation doesn't point at yet may still be being claimed by its creator. */
const CLAIM_GRACE_MS = 60_000;

export interface EventLog {
  from: EventSource;
  kind: string;
  /** Never the filled text: a {{field}} template or a hidden form. */
  text: string;
  meta?: Record<string, unknown>;
}

/** Queues a WhatsApp text for Instinct, then logs `log` (never the text itself when it holds values). */
export async function sendToInstinct(
  deps: EngineDeps,
  jobId: string,
  kind: OutboundKind,
  text: string,
  log: EventLog,
): Promise<void> {
  await deps.outbound.send({ v: 1, jobId, kind, text, createdAt: isoNow(deps) });
  deps.log.info("sent to instinct", { jobId, kind });
  await logEvent(deps, jobId, log.from, log.kind, log.text, log.meta);
}

/**
 * started: task sent. ended: the job could not start and was ended (lock released).
 * busy: another job holds the lock. skipped: the job is no longer QUEUED.
 */
export type StartResult = "started" | "ended" | "busy" | "skipped";

export async function tryStartJob(deps: EngineDeps, jobId: string): Promise<StartResult> {
  const { store } = deps;
  const job = await store.getJob(jobId);
  if (!job || job.status !== "QUEUED") return "skipped";
  if (!(await store.acquireLock(jobId, isoNow(deps)))) return "busy";
  await logEvent(deps, jobId, "system", "LOCK_ACQUIRED", "Took the Instinct lock");

  // Re-read the profile: it may have changed while the job was queued.
  const ctx = await ctxForJob(deps, job);
  const task = renderInstinctTask(jobId, job.plan, ctx.profile);
  if (task.missing.length > 0) {
    await endJob(deps, job, "FAILED", {
      failure: { code: "MISSING_DETAILS", reason: `Missing profile fields: ${task.missing.join(", ")}` },
      toUser: needDetailsText(task.missing, ctx.language),
      // Keep the chat context so the user's answer re-plans the same request.
      keepChatContext: true,
      startNext: false,
    });
    await store.releaseLock(jobId, isoNow(deps)); // in case another invocation ended the job first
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
    await sendToInstinct(deps, jobId, "TASK", task.message, { from: "system", kind: "TASK_SENT", text: task.template });
  } catch (err) {
    await logError(deps, jobId, "send task", err);
    await endJob(deps, sent, "FAILED", {
      failure: { code: "SEND_FAILED", reason: "Could not queue the task message" },
      toUser: renderExtraTemplate("error", ctx.language),
      startNext: false,
    });
    return "ended";
  }
  await step(deps, jobId, "stage started", () => sendStage(deps, ctx, jobId, "started"));
  return "started";
}

export type EndStatus = "DONE" | "FAILED" | "ABORTED";

export interface EndJobOptions {
  toUser?: string;
  /** Saved instead of leak_fallback if toUser is blocked by the leak check. */
  fallbackToUser?: string;
  attachments?: string[];
  failure?: { code: string; reason: string };
  result?: Record<string, unknown>;
  /** Send Instinct "Please stop this job." */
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
  const patch: JobPatch = {
    status,
    pending: null,
    ...(opts.failure ? { failure: opts.failure } : {}),
    ...(opts.result ? { result: opts.result } : {}),
  };
  const ended = await store.updateJob(jobId, patch, isoNow(deps), NON_TERMINAL_STATUSES);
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
      const saved = await sayToUser(deps, ctx, toUser, opts.attachments ?? [], {
        ...(opts.fallbackToUser !== undefined ? { fallback: opts.fallbackToUser } : {}),
      });
      finalSk = saved.sk;
      if (opts.logAs) await logEvent(deps, jobId, opts.logAs.from, opts.logAs.kind, saved.text, { status });
    });
  }

  if (await store.releaseLock(jobId, isoNow(deps))) {
    await logEvent(deps, jobId, "system", "LOCK_RELEASED", `Released the Instinct lock (job ${status})`);
  }
  const contextStartSk = opts.keepChatContext
    ? undefined
    : (finalSk ?? (await store.lastMessages(conversationId, 1))[0]?.sk);
  await store.releaseConversation(conversationId, jobId, contextStartSk, isoNow(deps));

  if (opts.startNext !== false) await step(deps, null, "start next queued", () => startNextQueued(deps));
  return true;
}

/** While the lock is free, starts the oldest QUEUED job whose conversation still points at it. */
export async function startNextQueued(deps: EngineDeps): Promise<void> {
  const { store } = deps;
  const tried = new Set<string>(); // the byStatus index is eventually consistent: try each job once
  for (;;) {
    if (await store.getLockHolder()) return;
    const next = (await store.jobsByStatus("QUEUED", 5)).find((j) => !tried.has(j.jobId));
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
