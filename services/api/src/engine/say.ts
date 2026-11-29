// Every assistant message and every job event is written here.
// sayToUser() runs the leak check (Section 5.6) on everything the user sees,
// fixed templates included; logEvent() writes the job log; logError() makes
// failures visible in both the job log and CloudWatch. CloudWatch lines carry
// ids, kinds and rule labels only, never message text.

import {
  checkLeak,
  renderUserTemplate,
  type EventSource,
  type JobEventRecord,
  type Language,
  type Stage,
} from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { errorMessage, isoNow, sortKey, type Ctx } from "./context.js";

export async function logEvent(
  deps: EngineDeps,
  jobId: string,
  from: EventSource,
  kind: string,
  text: string,
  meta: Record<string, unknown> = {},
): Promise<JobEventRecord> {
  const event: JobEventRecord = { jobId, sk: sortKey(deps), from, kind, text, meta };
  await deps.store.putEvent(event);
  return event;
}

/** The text that will actually be saved: the message, or leak_fallback if the leak check blocks it. */
export function screenForUser(text: string, language: Language | null): { text: string; matches: string[] } {
  const leak = checkLeak(text);
  return leak.blocked ? { text: renderUserTemplate("leak_fallback", language), matches: leak.matches } : { text, matches: [] };
}

export interface SavedMessage {
  sk: string;
  /**
   * What was saved (leak_fallback or the fallback if the original was blocked), with
   * profile values masked: callers log it, and a message may quote the user's own details.
   */
  text: string;
}

export interface SayOptions {
  /**
   * Skip the leak check: only for fixed templates that quote website text on purpose
   * (e.g. the consent quote). The caller must have removed braces from the quote.
   */
  trusted?: boolean;
  /** Saved instead of leak_fallback when the text is blocked (e.g. a fixed final-result message). */
  fallback?: string;
}

export async function sayToUser(
  deps: EngineDeps,
  ctx: Ctx,
  text: string,
  attachments: string[] = [],
  opts: SayOptions = {},
): Promise<SavedMessage> {
  const checked = opts.trusted ? { text, matches: [] as string[] } : screenForUser(text, ctx.language);
  const screened =
    checked.matches.length > 0 && opts.fallback !== undefined ? { ...checked, text: opts.fallback } : checked;
  if (screened.matches.length > 0) {
    deps.log.warn("leak check blocked a message", { conversationId: ctx.conversationId, jobId: ctx.jobId, matches: screened.matches });
    if (ctx.jobId) {
      // sensitive: the original may quote code-handled text (e.g. a consent quote), so it never goes to the LLM.
      await logEvent(deps, ctx.jobId, "system", "LEAK_BLOCKED", "A message to the user was blocked by the leak check", {
        original: ctx.mask(text),
        matches: screened.matches,
        sensitive: true,
      });
    }
  }
  const sk = sortKey(deps);
  await deps.store.putMessage({
    conversationId: ctx.conversationId,
    sk,
    role: "assistant",
    text: screened.text,
    attachments,
    jobId: ctx.jobId,
  });
  return { sk, text: ctx.mask(screened.text) };
}

/** Sends a progress stage message once per job (Section 5.4). */
export async function sendStage(deps: EngineDeps, ctx: Ctx, jobId: string, stage: Stage): Promise<void> {
  if (!(await deps.store.markStageSent(jobId, stage, isoNow(deps)))) return;
  await logEvent(deps, jobId, "system", "STAGE", stage, { stage });
  await sayToUser(deps, ctx, renderUserTemplate(`stage.${stage}`, ctx.language));
}

/** Logs an error to CloudWatch and, for a job, as an ERROR job event. Never throws. */
export async function logError(deps: EngineDeps, jobId: string | null, where: string, err: unknown): Promise<void> {
  const message = errorMessage(err);
  deps.log.error("engine error", { where, jobId, message });
  if (!jobId) return;
  try {
    await logEvent(deps, jobId, "system", "ERROR", `Error in ${where}`, { where, message });
  } catch (logErr) {
    deps.log.error("could not log ERROR event", { where, jobId, message: errorMessage(logErr) });
  }
}

/** Runs one step; a failure is logged and does not stop the steps after it. */
export async function step(deps: EngineDeps, jobId: string | null, where: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    await logError(deps, jobId, where, err);
  }
}
