import { z } from "zod";
import {
  FLOW_STEPS,
  LANGUAGES,
  TASK_TYPES,
  type EventSource,
  type JobStatus,
  type Language,
  type PendingType,
  type Stage,
} from "./constants.js";
import { redactIds } from "./redact.js";
import { normalizeFieldName, vaultFieldFor } from "./vault.js";

// ---------------------------------------------------------------------------
// Helpers. LLM output is validated leniently on shape (null vs "", casing)
// and strictly on meaning (a "ready" plan must be complete).
// ---------------------------------------------------------------------------

/** string | null | undefined -> trimmed string ("" when missing). */
const looseStr = () =>
  z
    .string()
    .nullish()
    .transform((v) => (v ?? "").trim());

/** string | number | null | undefined -> string. For values like reference numbers. */
const looseText = () =>
  z
    .union([z.string(), z.number()])
    .nullish()
    .transform((v) => (v == null ? "" : String(v).trim()));

/** "" | null | undefined -> null, otherwise the trimmed string. */
const optionalStr = () =>
  z
    .string()
    .nullish()
    .transform((v) => {
      const t = (v ?? "").trim();
      return t === "" ? null : t;
    });

/** Case-insensitive enum: "Ready" and " READY " both parse as "ready". */
const ciEnum = <const T extends readonly [string, ...string[]]>(values: T, toUpper = false) =>
  z
    .string()
    .transform((s) => (toUpper ? s.trim().toUpperCase() : s.trim().toLowerCase()))
    .pipe(z.enum(values));

const fieldNameList = () =>
  z
    .array(z.string())
    .nullish()
    .transform((v) => [...new Set((v ?? []).map(normalizeFieldName).filter(Boolean))]);

// ---------------------------------------------------------------------------
// Router planning output (Appendix A)
// ---------------------------------------------------------------------------

export const PlanRegionSchema = z
  .object({ state: looseStr(), district: looseStr(), city: looseStr() })
  .nullish()
  .transform((v) => v ?? { state: "", district: "", city: "" });

export const PlanningOutputSchema = z
  .object({
    status: ciEnum(["ready", "clarify", "out_of_scope"]),
    message_to_user: looseStr(),
    language: ciEnum(LANGUAGES),
    task_type: z
      .string()
      .nullish()
      .transform((v) => (v ?? "").trim().toUpperCase())
      .pipe(z.union([z.enum(TASK_TYPES), z.literal("")])),
    goal: looseStr(),
    authority: looseStr(),
    region: PlanRegionSchema,
    site_id: optionalStr(),
    start_url: optionalStr(),
    flow: z
      .array(ciEnum(FLOW_STEPS, true))
      .nullish()
      .transform((v) => v ?? []),
    steps: z
      .array(z.string())
      .nullish()
      .transform((v) => (v ?? []).map((s) => s.trim()).filter(Boolean)),
    fields_needed: fieldNameList(),
    missing_fields: fieldNameList(),
    free_text: z
      .union([z.record(z.string(), z.string()), z.string()])
      .nullish()
      .transform((v): Record<string, string> => {
        if (v == null) return {};
        if (typeof v === "string") return v.trim() ? { text: v.trim() } : {};
        return Object.fromEntries(
          Object.entries(v)
            .map(([k, t]) => [k.trim(), t.trim()] as const)
            .filter(([k, t]) => k !== "" && t !== ""),
        );
      }),
    expected_output: looseStr(),
  })
  .superRefine((plan, ctx) => {
    if (plan.status === "ready") {
      const need = (cond: boolean, path: string, message: string) => {
        if (!cond) ctx.addIssue({ code: "custom", path: [path], message });
      };
      need(plan.task_type !== "", "task_type", "task_type is required when status is ready");
      need(plan.goal !== "", "goal", "goal is required when status is ready");
      need(plan.authority !== "", "authority", "authority is required when status is ready");
      need(plan.flow.length > 0, "flow", "flow must list at least one step when status is ready");
      need(plan.expected_output !== "", "expected_output", "expected_output is required when status is ready");
      if (plan.start_url !== null && !/^https?:\/\//i.test(plan.start_url)) {
        ctx.addIssue({ code: "custom", path: ["start_url"], message: "start_url must be an http(s) URL or null" });
      }
    } else if (plan.message_to_user === "") {
      ctx.addIssue({
        code: "custom",
        path: ["message_to_user"],
        message: `message_to_user is required when status is ${plan.status}`,
      });
    }
  });
export type PlanningOutput = z.output<typeof PlanningOutputSchema>;

// ---------------------------------------------------------------------------
// Supervisor output (Appendix C)
// ---------------------------------------------------------------------------

export const SUPERVISOR_ACTIONS = ["reply_to_agent", "ask_user", "final_to_user", "abort", "none"] as const;
export type SupervisorAction = (typeof SUPERVISOR_ACTIONS)[number];

export const SupervisorOutputSchema = z
  .object({
    action: ciEnum(SUPERVISOR_ACTIONS),
    to_agent: looseStr(),
    to_user: looseStr(),
    verified: z
      .boolean()
      .nullish()
      .transform((v) => v ?? false),
    reason: looseStr(),
  })
  .superRefine((out, ctx) => {
    if (out.action === "reply_to_agent" && out.to_agent === "") {
      ctx.addIssue({ code: "custom", path: ["to_agent"], message: "to_agent is required for reply_to_agent" });
    }
    if (["ask_user", "final_to_user", "abort"].includes(out.action) && out.to_user === "") {
      ctx.addIssue({ code: "custom", path: ["to_user"], message: `to_user is required for ${out.action}` });
    }
  });
export type SupervisorOutput = z.output<typeof SupervisorOutputSchema>;

// ---------------------------------------------------------------------------
// Instinct DONE payload (Appendix B). Lenient: unknown keys are kept.
// ---------------------------------------------------------------------------

export const DoneResultSchema = z.looseObject({
  result: looseText(),
  reference_id: looseText(),
  page_url: looseText(),
  screenshots: z
    .array(z.union([z.string(), z.number()]))
    .nullish()
    .transform((v) => (v ?? []).map(String)),
  notes: looseText(),
});
export type DoneResult = z.output<typeof DoneResultSchema>;

// ---------------------------------------------------------------------------
// Profiles and API bodies (Section 6)
// ---------------------------------------------------------------------------

export const PROFILE_FIELD_NAME = /^[a-z][a-z0-9_]{0,63}$/;
export const PROFILE_VALUE_MAX = 500;
export const MESSAGE_TEXT_MAX = 4000;

function checkFieldName(raw: string, ctx: z.RefinementCtx): string | null {
  const name = normalizeFieldName(raw);
  const vault = vaultFieldFor(name);
  if (vault) {
    ctx.addIssue({
      code: "custom",
      path: [raw],
      message: `"${raw}" is an ID field (${vault}) and is never stored. It stays in the executor's own vault.`,
    });
    return null;
  }
  if (!PROFILE_FIELD_NAME.test(name)) {
    ctx.addIssue({
      code: "custom",
      path: [raw],
      message: `"${raw}" is not a valid field name (letters, digits and underscores, starting with a letter, max 64)`,
    });
    return null;
  }
  return name;
}

/** Rejects values shaped like a vault-only ID (grouped Aadhaar, PAN), whatever the field is called. */
function checkFieldValue(raw: string, value: string, ctx: z.RefinementCtx): boolean {
  if (redactIds(value) === value) return true;
  ctx.addIssue({
    code: "custom",
    path: [raw],
    message: `The value of "${raw}" looks like an ID number (Aadhaar/PAN). ID numbers are never stored; they stay in the executor's own vault.`,
  });
  return false;
}

/** Profile for POST /users: names normalized, vault-only names rejected. */
export const ProfileSchema = z
  .record(z.string(), z.string().trim().max(PROFILE_VALUE_MAX))
  .transform((profile, ctx) => {
    const out: Record<string, string> = {};
    for (const [raw, value] of Object.entries(profile)) {
      const name = checkFieldName(raw, ctx);
      if (name && value !== "" && checkFieldValue(raw, value, ctx)) out[name] = value;
    }
    return out;
  });

/** Profile patch for PUT /users/{userId}/profile: null or "" removes a field. */
export const ProfilePatchSchema = z
  .record(z.string(), z.string().trim().max(PROFILE_VALUE_MAX).nullable())
  .refine((p) => Object.keys(p).length > 0, { message: "profile must have at least one field" })
  .transform((patch, ctx) => {
    const set: Record<string, string> = {};
    const remove: string[] = [];
    for (const [raw, value] of Object.entries(patch)) {
      const name = checkFieldName(raw, ctx);
      if (!name) continue;
      if (value === null || value === "") remove.push(name);
      else if (checkFieldValue(raw, value, ctx)) set[name] = value;
    }
    return { set, remove };
  });

export const CreateUserBodySchema = z.object({ profile: ProfileSchema.default({}) });
export const UpdateProfileBodySchema = z.object({ profile: ProfilePatchSchema });
export const CreateConversationBodySchema = z.object({ userId: z.uuid() });
export const PostMessageBodySchema = z.object({ text: z.string().trim().min(1).max(MESSAGE_TEXT_MAX) });
export const ListMessagesQuerySchema = z.object({ after: z.string().max(200).optional() });

export type CreateUserBody = z.output<typeof CreateUserBodySchema>;
export type UpdateProfileBody = z.output<typeof UpdateProfileBodySchema>;
export type CreateConversationBody = z.output<typeof CreateConversationBodySchema>;
export type PostMessageBody = z.output<typeof PostMessageBodySchema>;

// ---------------------------------------------------------------------------
// Site registry (Section 4, Appendix A) - validated when seeding.
// ---------------------------------------------------------------------------

export const SiteEntrySchema = z.object({
  siteId: z.string().regex(/^[A-Za-z0-9_]+$/),
  authority: z.string().min(1),
  region: z.object({ state: z.string(), districts: z.array(z.string()).default([]) }),
  task_types: z.array(z.enum(TASK_TYPES)).min(1),
  start_url: z.url(),
  steps: z.array(z.string()).default([]),
  required_fields: z.array(z.string().regex(PROFILE_FIELD_NAME)).default([]),
  upload_limits: z.string().default(""),
  notes: z.string().default(""),
  worksFromInstinct: z.boolean().default(false),
});
export type SiteEntry = z.output<typeof SiteEntrySchema>;

// ---------------------------------------------------------------------------
// Stored records (Section 4). Plain types: written by our own code.
// ---------------------------------------------------------------------------

export interface UserRecord {
  userId: string;
  profile: Record<string, string>;
  createdAt: string;
}

export interface ConversationRecord {
  conversationId: string;
  userId: string;
  language: Language | null;
  activeJobId: string | null;
  /**
   * Planning only reads messages with sk greater than this (null = all).
   * Set to the final message's sk when a job ends, so a finished task isn't planned again.
   */
  contextStartSk: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MessageRecord {
  conversationId: string;
  sk: string;
  role: "user" | "assistant";
  text: string;
  attachments: string[];
  jobId: string | null;
}

export interface JobPending {
  type: PendingType;
  promptToUser: string;
  askedAt: string;
  /** CAPTCHA asked before its image arrived: send the image when it comes. */
  needsImage?: boolean;
}

export interface JobCounters {
  routerExchanges: number;
  helpCount: number;
  /** Supervisor-ordered retries after FAILED SITE_DOWN / UNKNOWN (Appendix C). */
  retryCount: number;
  /** Sweeper attempts to verify a DONE (separate from retryCount). Missing on old records = 0. */
  verifyAttempts?: number;
}

/** An Instinct event whose supervisor call failed; the sweeper retries it (bounded). */
export interface PendingDecision {
  eventSk: string;
  since: string;
  attempts: number;
}

export interface JobRecord {
  jobId: string;
  conversationId: string;
  userId: string;
  status: JobStatus;
  plan: PlanningOutput;
  pending: JobPending | null;
  counters: JobCounters;
  screenshots: string[];
  result: Record<string, unknown> | null;
  failure: { code: string; reason: string } | null;
  stagesSent: Stage[];
  /** The conversation's contextStartSk when the job was created; the supervisor sees chat after it. */
  chatStartSk: string | null;
  sentAt: string | null;
  lastInstinctAt: string | null;
  lastUserAt: string | null;
  lastStageAt: string | null;
  /** When the job entered VERIFYING (DONE received). */
  verifyingSince: string | null;
  /** Screenshot count when DONE arrived: only images after DONE count towards verification. */
  screenshotsAtDone?: number | null;
  /** Last time anything was sent to Instinct; restarts the 10-minute silence timer. */
  lastSentAt?: string | null;
  /** Last time an OTP / captcha answer was forwarded; user text soon after is treated as sensitive. */
  codeForwardedAt?: string | null;
  /** When the job reached a terminal status. */
  endedAt?: string | null;
  /** Set when a STOP was sent: the lock is held (drained) until Instinct goes quiet. */
  stopSentAt?: string | null;
  pendingDecision?: PendingDecision | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobEventRecord {
  jobId: string;
  sk: string;
  from: EventSource;
  kind: string;
  /** Never a filled message: templates keep {{field}}, OTP/captcha replies are hidden. */
  text: string;
  meta: Record<string, unknown>;
}

export interface Improvisation {
  at: string;
  jobId: string;
  text: string;
}

export interface SiteRecord extends SiteEntry {
  improvisations?: Improvisation[];
}
