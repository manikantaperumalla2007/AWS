// Small helpers shared by the engine modules: status sets, time from the
// injected clock, and the context needed to talk to a user about a job.

import {
  ACTIVE_JOB_STATUSES,
  TERMINAL_JOB_STATUSES,
  newSortKey,
  redactUserText,
  type JobEventRecord,
  type JobRecord,
  type JobStatus,
  type Language,
} from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { profileMasker, type Masker } from "./mask.js";

/** Job id under which Instinct messages that belong to no known job are logged (without their text). */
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

/**
 * What the user typed, made safe for the job log and the LLM (Section 7): saved
 * profile values masked, vault-only ID numbers hidden and, when `codes` is set
 * (near an OTP/captcha prompt), one-time codes hidden too.
 */
export function safeUserText(ctx: Ctx, text: string, codes: boolean): string {
  return redactUserText(ctx.mask(text), { codes });
}

/** User text this close to an OTP/captcha prompt or forward (before or after) may hold the code. */
const CODE_WINDOW_MS = 20 * 60_000;

const CODE_TYPES: readonly string[] = ["OTP", "CAPTCHA"];

/** What a job's log says about code-handled chat (OTP, captcha, consent). */
export interface CodeHistory {
  /** Chat messages that are code prompts or the user's replies to them: never shown to the LLM. */
  hiddenSks: Set<string>;
  /** When an OTP or captcha was asked for or forwarded (ms since the epoch). */
  codeTimes: number[];
}

/** Adds one job's code prompts and forwards to `into` (a conversation may span several jobs). */
export function codeHistory(
  job: JobRecord | null,
  events: readonly JobEventRecord[],
  into: CodeHistory = { hiddenSks: new Set(), codeTimes: [] },
): CodeHistory {
  for (const e of events) {
    const messageSk = e.meta["messageSk"];
    if (e.meta["sensitive"] === true && typeof messageSk === "string") into.hiddenSks.add(messageSk);
    const type = e.meta["type"] ?? e.meta["pendingType"];
    if (["PROMPTED", "FORWARDED", "USER_REPLY"].includes(e.kind) && CODE_TYPES.includes(String(type))) {
      into.codeTimes.push(sortKeyTime(e.sk));
    }
  }
  if (job?.codeForwardedAt) into.codeTimes.push(Date.parse(job.codeForwardedAt));
  if (job?.pending && CODE_TYPES.includes(job.pending.type)) into.codeTimes.push(Date.parse(job.pending.askedAt));
  return into;
}

/** True if `at` (ms) is within `windowMs` of an OTP/captcha prompt or forward. */
export function nearCode(history: CodeHistory, at: number, windowMs = CODE_WINDOW_MS): boolean {
  return history.codeTimes.some((t) => Math.abs(at - t) <= windowMs);
}

export function errorMessage(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.slice(0, 500);
}
