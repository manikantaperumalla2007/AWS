// Contracts between the engine and the outside world. The engine (src/engine)
// only talks to these interfaces; src/lib/store-dynamo.ts and the AWS adapters
// implement them for Lambda, src/lib/store-memory.ts implements Store for tests.

import type {
  ConversationRecord,
  Improvisation,
  JobCounters,
  JobEventRecord,
  JobRecord,
  JobStatus,
  Language,
  LlmClient,
  MessageRecord,
  OutboundMessage,
  ProcessEvent,
  SiteEntry,
  SiteRecord,
  Stage,
  UserRecord,
} from "@govagent/shared";

/**
 * Top-level job attributes the engine may change with updateJob. A key whose
 * value is undefined is left as it is; null is stored. (stagesSent, lastStageAt,
 * screenshots and single counters have their own atomic methods.)
 */
export type JobPatch = Partial<
  Pick<
    JobRecord,
    | "status"
    | "pending"
    | "result"
    | "failure"
    | "sentAt"
    | "lastInstinctAt"
    | "lastUserAt"
    | "verifyingSince"
    | "counters"
    | "screenshotsAtDone"
    | "lastSentAt"
    | "codeForwardedAt"
    | "endedAt"
    | "stopSentAt"
    | "pendingDecision"
  >
>;

/**
 * Pseudo job id in govagent-job-events under which claimOnce keeps its markers.
 * They are not job events: nothing may serve this id as a job or a job log.
 */
export const DEDUP_JOB_ID = "DEDUP";

/**
 * Pseudo job id in govagent-job-events under which consumeQuota keeps the guest
 * counters (docs/GUEST-MODE.md). Their keys hold IPs: nothing may serve this id.
 */
export const QUOTA_JOB_ID = "QUOTA";

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

/**
 * Persistence. Every method is a single DynamoDB request in the real store
 * (no transactions), so callers must not assume two calls are atomic.
 * "Conditional" methods return false / null instead of throwing when their
 * condition fails. Lists are ascending by sort key unless stated otherwise.
 */
export interface Store {
  // --- users (govagent-users) ---
  /** Creates the user. Throws ConflictError if userId exists. */
  putUser(user: UserRecord): Promise<void>;
  getUser(userId: string): Promise<UserRecord | null>;
  /**
   * Sets and removes profile fields in one update (a field in both is removed).
   * Returns the updated user, or null if the user doesn't exist.
   */
  patchProfile(userId: string, set: Record<string, string>, remove: string[]): Promise<UserRecord | null>;

  // --- conversations (govagent-conversations) ---
  /** Creates the conversation. Throws ConflictError if it exists. */
  putConversation(conversation: ConversationRecord): Promise<void>;
  getConversation(conversationId: string): Promise<ConversationRecord | null>;
  /** Sets language and updatedAt. */
  setConversationLanguage(conversationId: string, language: Language, at: string): Promise<void>;
  /** Sets updatedAt only. */
  touchConversation(conversationId: string, at: string): Promise<void>;
  /** Conditional: sets activeJobId = jobId only if activeJobId is null or absent. */
  claimConversation(conversationId: string, jobId: string, at: string): Promise<boolean>;
  /**
   * Conditional: if activeJobId = jobId, sets it to null and sets contextStartSk
   * (when contextStartSk is not undefined). Returns false if activeJobId was something else.
   */
  releaseConversation(
    conversationId: string,
    jobId: string,
    contextStartSk: string | null | undefined,
    at: string,
  ): Promise<boolean>;

  // --- messages (govagent-messages, PK conversationId, SK sk) ---
  putMessage(message: MessageRecord): Promise<void>;
  getMessage(conversationId: string, sk: string): Promise<MessageRecord | null>;
  /** Messages with sk > afterSk (all if undefined), ascending, at most limit (default 100). */
  listMessages(conversationId: string, opts?: { afterSk?: string; limit?: number }): Promise<MessageRecord[]>;
  /** The newest n messages with sk > afterSk (all if undefined), returned in ascending order. */
  lastMessages(conversationId: string, n: number, opts?: { afterSk?: string }): Promise<MessageRecord[]>;

  // --- jobs (govagent-jobs, PK jobId, GSI byStatus: PK status, SK createdAt) ---
  /** Conditional create: false if jobId already exists. */
  createJob(job: JobRecord): Promise<boolean>;
  getJob(jobId: string): Promise<JobRecord | null>;
  /**
   * Conditional update of top-level attributes; always sets updatedAt = at.
   * Fails (returns null) if the job doesn't exist, or expectStatus is given
   * and the job's status is not in it. Returns the job after the update.
   */
  updateJob(jobId: string, patch: JobPatch, at: string, expectStatus?: readonly JobStatus[]): Promise<JobRecord | null>;
  /** Appends to screenshots (the same key twice is kept twice). Returns the new count, 0 if the job doesn't exist. */
  addScreenshot(jobId: string, s3Key: string, at: string): Promise<number>;
  /** Atomically adds `by` (default 1) to counters[counter]. Returns the new value. Throws if the job doesn't exist. */
  incrementCounter(jobId: string, counter: keyof JobCounters, at: string, by?: number): Promise<number>;
  /** Conditional: appends stage to stagesSent and sets lastStageAt = at, only if not already in stagesSent. */
  markStageSent(jobId: string, stage: Stage, at: string): Promise<boolean>;
  /** Jobs with this status, oldest createdAt first, at most limit (default 25). Eventually consistent (GSI). */
  jobsByStatus(status: JobStatus, limit?: number): Promise<JobRecord[]>;

  // --- global Instinct lock (item jobId = "LOCK#instinct" in govagent-jobs) ---
  getLockHolder(): Promise<string | null>;
  /** Conditional: takes the lock if free (activeJobId absent or null). */
  acquireLock(jobId: string, at: string): Promise<boolean>;
  /** Conditional: frees the lock only if jobId holds it. */
  releaseLock(jobId: string, at: string): Promise<boolean>;

  // --- job events (govagent-job-events, PK jobId, SK sk) ---
  putEvent(event: JobEventRecord): Promise<void>;
  /** Events with sk > afterSk (all if undefined), ascending, at most limit (default 500). */
  listEvents(jobId: string, opts?: { afterSk?: string; limit?: number }): Promise<JobEventRecord[]>;

  // --- idempotency ---
  /**
   * Conditional: records `key` the first time and returns true; returns false if it was
   * already recorded. Used so a redelivered SQS message or a duplicate async invoke is
   * handled once (keys "msg#<conversationId>#<sk>" and "wa#<waMessageId>#<part>").
   * Stored in govagent-job-events under jobId DEDUP_JOB_ID, with sk = key.
   */
  claimOnce(key: string, at: string): Promise<boolean>;

  // --- guest quotas ---
  /**
   * Atomic conditional increment of the counter `key`: adds 1 and returns true only
   * while the count is below `limit`; returns false (and changes nothing) once it
   * reached it. Stored in govagent-job-events under jobId QUOTA_JOB_ID, with sk = key
   * (e.g. "2026-11-30#ip#203.0.113.7#messages").
   */
  consumeQuota(key: string, limit: number, at: string): Promise<boolean>;

  // --- sites (govagent-sites) ---
  listSites(): Promise<SiteRecord[]>;
  getSite(siteId: string): Promise<SiteRecord | null>;
  /** Upsert; keeps existing improvisations. */
  putSite(site: SiteEntry): Promise<void>;
  /** Appends to improvisations. No-op if the site doesn't exist. */
  appendImprovisation(siteId: string, improvisation: Improvisation): Promise<void>;
}

/** Sends to govagent-outbound.fifo (group "instinct", unique dedup id). */
export interface OutboundQueue {
  send(message: OutboundMessage): Promise<void>;
}

/** Invokes the process Lambda asynchronously (InvocationType Event). */
export interface ProcessInvoker {
  invoke(event: ProcessEvent): Promise<void>;
}

/** Presigned GET URLs for screenshots (1 hour). */
export interface Presigner {
  url(s3Key: string): Promise<string>;
}

export interface Clock {
  now(): Date;
}

export interface Logger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

/** Everything the engine needs. The LLM client is created lazily (its key comes from SSM). */
export interface EngineDeps {
  store: Store;
  outbound: OutboundQueue;
  llm: () => Promise<LlmClient>;
  clock: Clock;
  log: Logger;
}
