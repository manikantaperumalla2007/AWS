// Small helpers shared by the engine modules: status sets, time from the
// injected clock, and the context needed to talk to a user about a job.

import {
  ACTIVE_JOB_STATUSES,
  TERMINAL_JOB_STATUSES,
  newSortKey,
  type JobRecord,
  type JobStatus,
  type Language,
} from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { profileMasker, type Masker } from "./mask.js";

/** Job id for Instinct messages that arrive while no job holds the lock. */
export const UNASSIGNED_JOB_ID = "UNASSIGNED";

export const NON_TERMINAL_STATUSES: readonly JobStatus[] = ["QUEUED", ...ACTIVE_JOB_STATUSES];

export function isTerminal(status: JobStatus): boolean {
  return (TERMINAL_JOB_STATUSES as readonly JobStatus[]).includes(status);
}

/** SENT, RUNNING, WAITING_USER or VERIFYING: the job holds the Instinct lock. */
export function isActive(status: JobStatus): boolean {
  return (ACTIVE_JOB_STATUSES as readonly JobStatus[]).includes(status);
}

export function isoNow(deps: EngineDeps): string {
  return deps.clock.now().toISOString();
}

export function msSince(deps: EngineDeps, iso: string): number {
  return deps.clock.now().getTime() - Date.parse(iso);
}

export function sortKey(deps: EngineDeps): string {
  return newSortKey(deps.clock.now());
}

/** When a message or event was written, from its "<ISO>#<ulid>" sort key. */
export function sortKeyTime(sk: string): number {
  return Date.parse(sk.split("#", 1)[0] ?? "");
}

/** Where a user-facing message goes and how to word it, plus the profile for this job's user. */
export interface Ctx {
  conversationId: string;
  /** null before a job exists (planning replies). */
  jobId: string | null;
  language: Language | null;
  profile: Record<string, string>;
  /** Swaps saved profile values in outside text for {{field}} (see mask.ts). */
  mask: Masker;
}

export function makeCtx(
  conversationId: string,
  jobId: string | null,
  language: Language | null,
  profile: Record<string, string>,
): Ctx {
  return { conversationId, jobId, language, profile, mask: profileMasker(profile) };
}

/** Loads the conversation language and user profile for a job. */
export async function ctxForJob(deps: EngineDeps, job: JobRecord): Promise<Ctx> {
  const [conversation, user] = await Promise.all([
    deps.store.getConversation(job.conversationId),
    deps.store.getUser(job.userId),
  ]);
  return makeCtx(job.conversationId, job.jobId, conversation?.language ?? job.plan.language, user?.profile ?? {});
}

export function errorMessage(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.slice(0, 500);
}
