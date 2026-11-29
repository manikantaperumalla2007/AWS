// Fixed vocabularies and limits from PRD.md. Everything else imports these
// instead of repeating string literals.

/** Section 7: never stored in DynamoDB, never sent over WhatsApp, never shown to the LLM. */
export const VAULT_ONLY_FIELDS = ["aadhaar", "pan", "passport", "voter_id", "driving_licence"] as const;
export type VaultOnlyField = (typeof VAULT_ONLY_FIELDS)[number];

/** Text that replaces a vault-only field in anything sent to Instinct. */
export const VAULT_PHRASE = "use the one saved in your vault";

/** Section 5.1: NEED_INPUT[TYPE] types. */
export const NEED_TYPES = [
  "OTP",
  "CAPTCHA",
  "CONSENT",
  "PAYMENT",
  "INFO",
  "CHOICE",
  "CONFIRM_SUBMIT",
  "HELP",
] as const;
export type NeedType = (typeof NEED_TYPES)[number];

/** Section 5.2: these are handled by code and must never reach the LLM. */
export const CODE_HANDLED_NEED_TYPES = ["OTP", "CAPTCHA", "CONSENT", "PAYMENT"] as const satisfies readonly NeedType[];

/** Section 5.1: prefixes without a [TYPE]. */
export const SIMPLE_PREFIXES = ["STATUS", "IMPROVISED", "PAYMENT_READY", "DONE", "FAILED"] as const;
export type SimplePrefix = (typeof SIMPLE_PREFIXES)[number];

/** Appendix B: failure codes Instinct may send after FAILED:. */
export const FAILURE_CODES = [
  "GEO_BLOCKED",
  "SITE_DOWN",
  "OTP_BUG",
  "ACCOUNT_LOCKED",
  "CAPTCHA_NOT_RENDERING",
  "WRONG_JURISDICTION",
  "OFFLINE_ONLY",
  "UPLOAD_LIMIT",
  "USER_DECLINED",
  "UNKNOWN",
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** Appendix A: the only steps a plan's flow may use. */
export const FLOW_STEPS = [
  "LOGIN_PASSWORD",
  "LOGIN_OTP",
  "NAVIGATE",
  "SEARCH",
  "FILL",
  "UPLOAD",
  "VERIFY",
  "SUBMIT",
  "RETRIEVE",
  "PAY_HANDOFF",
] as const;
export type FlowStep = (typeof FLOW_STEPS)[number];

export const TASK_TYPES = ["COMPLAINT", "INFO", "APPLICATION", "STATUS_CHECK", "UPDATE_DETAILS"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const LANGUAGES = ["en", "hi", "hinglish"] as const;
export type Language = (typeof LANGUAGES)[number];

/** Section 4: job state machine. */
export const JOB_STATUSES = [
  "QUEUED",
  "SENT",
  "RUNNING",
  "WAITING_USER",
  "VERIFYING",
  "DONE",
  "FAILED",
  "ABORTED",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** A job in one of these holds the Instinct lock. */
export const ACTIVE_JOB_STATUSES = ["SENT", "RUNNING", "WAITING_USER", "VERIFYING"] as const satisfies readonly JobStatus[];
export const TERMINAL_JOB_STATUSES = ["DONE", "FAILED", "ABORTED"] as const satisfies readonly JobStatus[];

/** Section 4: what a job is waiting on while WAITING_USER. */
export const PENDING_TYPES = ["OTP", "CAPTCHA", "CONSENT", "ROUTER_QUESTION"] as const;
export type PendingType = (typeof PENDING_TYPES)[number];

/** Section 5.4: progress stages, in the order a job normally reaches them. */
export const STAGES = ["started", "logging_in", "filling", "submitting", "slow"] as const;
export type Stage = (typeof STAGES)[number];

export const EVENT_SOURCES = ["instinct", "router", "user", "system"] as const;
export type EventSource = (typeof EVENT_SOURCES)[number];

/** Global Instinct lock item in govagent-jobs (Section 4). */
export const LOCK_ITEM_ID = "LOCK#instinct";

/** Default table names (Section 4). Deployed code reads the real names from env. */
export const TABLE_NAMES = {
  users: "govagent-users",
  conversations: "govagent-conversations",
  messages: "govagent-messages",
  jobs: "govagent-jobs",
  jobEvents: "govagent-job-events",
  sites: "govagent-sites",
} as const;

/** Code-enforced limits and timeouts (Sections 5.3, 5.7, Phase 4). */
export const LIMITS = {
  maxRouterExchanges: 8,
  maxHelpPerJob: 3,
  instinctSilenceMs: 10 * 60_000,
  waitingUserMs: 15 * 60_000,
  verifyingWaitMs: 60_000,
  slowStageMs: 3 * 60_000,
  minSecondsBetweenSends: 3,
  supervisorEventTextMax: 500,
  supervisorChatMessages: 10,
} as const;

/** Router call settings (Phase 1). */
export const LLM_DEFAULTS = {
  temperature: 0.2,
  maxTokens: 4096,
} as const;
