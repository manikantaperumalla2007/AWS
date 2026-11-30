// Router planning mode (Appendix A) for a conversation with no active job:
// plan, fill missing details from the chat, create the job, start or queue it.
// Guests (docs/GUEST-MODE.md) get lookup-only jobs, within the daily job quota.

import {
  PLANNING_SYSTEM_PROMPT,
  PlanningOutputSchema,
  buildPlanningInput,
  callJson,
  detectLanguage,
  isVaultOnlyField,
  newJobId,
  redactIds,
  trustedSite,
  renderExtraTemplate,
  renderUserTemplate,
  type ChatLine,
  type ConversationRecord,
  type JobRecord,
  type Language,
  type PlanningOutput,
  type UserRecord,
} from "@govagent/shared";
import { UNKNOWN_IP, consumeGuestQuota } from "../lib/guest.js";
import type { EngineDeps } from "../lib/ports.js";
import { codeHistory, errorMessage, isoNow, makeCtx, type CodeHistory, type Ctx } from "./context.js";
import { missingFields, needDetailsText, saveDetailsFromChat } from "./details.js";
import { endJob, tryStartJob } from "./jobs.js";
import { logEvent, sayToUser } from "./say.js";
import { chatForLlm } from "./supervisor.js";

const PLANNING_CHAT_MESSAGES = 20;
/** Messages read before the planning window, to find the job that just ended there. */
const EARLIER_MESSAGES = 5;
/** How many of the newest jobs have their logs read for OTP/captcha/consent prompts and replies. */
const MAX_JOBS_CHECKED = 3;
const JOB_ID_TRIES = 5;
/** Recent user lines used to detect the reply language. */
const LANGUAGE_LINES = 3;

function userLanguage(chat: ChatLine[]): Language {
  return detectLanguage(chat.filter((l) => l.role === "user").slice(-LANGUAGE_LINES).map((l) => l.text));
}

/**
 * Public guest mode (docs/GUEST-MODE.md): visitors may run real tasks with their OWN
 * details (an OTP goes to their own phone, they confirm before anything is submitted,
 * they pay themselves through the official link). Never for a visitor: password
 * logins and uploads (passwords and documents would travel through chat and
 * WhatsApp), changing account details, and any vault-only ID (Instinct's vault
 * holds the owner's Aadhaar).
 */
const GUEST_FORBIDDEN_STEPS: ReadonlySet<string> = new Set(["LOGIN_PASSWORD", "UPLOAD"]);
const GUEST_TASK_TYPES: ReadonlySet<string> = new Set(["INFO", "STATUS_CHECK", "COMPLAINT", "APPLICATION"]);

/**
 * Words that point Instinct at an ID in its vault (the owner's IDs). Checked on every
 * text of a guest plan that goes into the task, not only fields_needed: the planner
 * copies the visitor's wording into goal, steps and free text.
 */
const GUEST_VAULT_WORDS =
  /\bvault\b|aadh?aa?r|\badhar\b|\bpan\b|\bepic\b|passport|voter\s*id|driving\s*licen[cs]e|\bDL\s*(no|number)\b|saved\s+id/i;

function mentionsVault(plan: PlanningOutput): boolean {
  const texts = [plan.goal, plan.expected_output, ...plan.steps, ...Object.keys(plan.free_text), ...Object.values(plan.free_text)];
  return texts.some((t) => GUEST_VAULT_WORDS.test(t));
}

export function isGuestAllowed(plan: PlanningOutput): boolean {
  return (
    GUEST_TASK_TYPES.has(plan.task_type) &&
    !plan.flow.some((s) => GUEST_FORBIDDEN_STEPS.has(s)) &&
    !plan.fields_needed.some((f) => isVaultOnlyField(f)) &&
    !mentionsVault(plan)
  );
}

/** One guest job at a time (queued or running): guests share the owner's only Instinct. */
async function guestJobInFlight(deps: EngineDeps): Promise<boolean> {
  const holder = await deps.store.getLockHolder();
  if (holder && (await deps.store.getJob(holder))?.guest === true) return true;
  return (await deps.store.jobsByStatus("QUEUED", 25)).some((j) => j.guest === true);
}

/**
 * Public guest mode. Either record counts: a guest conversation always has a guest
 * user, and an owner chatting in a guest's conversation (support) stays limited too.
 */
function isGuest(conversation: ConversationRecord, user: UserRecord): boolean {
  return user.guest === true || conversation.guest === true;
}

/** `guestIp`: from the api Lambda for guest messages; counts the per-IP job quota. */
export async function planAndStart(
  deps: EngineDeps,
  conversation: ConversationRecord,
  user: UserRecord,
  guestIp?: string,
): Promise<void> {
  const { store } = deps;
  const { conversationId } = conversation;
  // Replies use the conversation's language so far, until the plan sets it from this request.
  let ctx = makeCtx(conversationId, null, conversation.language, user.profile);
  const chat = await planningChat(deps, conversation, ctx);
  const language = userLanguage(chat.planner);

  let plan: PlanningOutput;
  let attempts: number;
  try {
    const sites = await store.listSites();
    const input = buildPlanningInput({
      conversation: chat.planner,
      sites,
      profile: user.profile,
      languageHint: language,
    });
    const res = await callJson(await deps.llm(), { system: PLANNING_SYSTEM_PROMPT, input, schema: PlanningOutputSchema });
    // Light models label plain English as Hinglish: the user's own words decide the template language.
    // Guardrail: Instinct is only pointed at a registry site or an official government address.
    plan = { ...res.data, language, ...trustedSite(res.data, sites) };
    attempts = res.attempts;
  } catch (err) {
    deps.log.error("planning failed", { conversationId, message: errorMessage(err) });
    await sayToUser(deps, ctx, renderExtraTemplate("error", ctx.language));
    return;
  }
  deps.log.info("plan", { conversationId, status: plan.status, attempts });

  await store.setConversationLanguage(conversationId, plan.language, isoNow(deps));
  ctx = { ...ctx, language: plan.language };
  if (plan.status !== "ready") {
    await sayToUser(deps, ctx, plan.message_to_user);
    return;
  }
  const guest = isGuest(conversation, user);
  if (guest && !isGuestAllowed(plan)) {
    // Checked before details are asked for or extracted: this task never runs here.
    deps.log.info("guest plan refused", { conversationId, task_type: plan.task_type });
    await sayToUser(deps, ctx, renderExtraTemplate("guest_lookup_only", plan.language));
    return;
  }

  let missing = missingFields(plan.fields_needed, user.profile);
  if (missing.length > 0) {
    const profile = await saveDetailsFromChat(deps, user.userId, chat.extractor, missing);
    if (profile) missing = missingFields(plan.fields_needed, profile);
  }
  if (missing.length > 0) {
    await sayToUser(deps, ctx, needDetailsText(missing, plan.language));
    return;
  }

  if (guest && (await guestJobInFlight(deps))) {
    deps.log.info("guest job refused: another guest job in flight", { conversationId });
    await sayToUser(deps, ctx, renderExtraTemplate("guest_busy", plan.language));
    return;
  }
  // Every guest job is a task on the owner's WhatsApp account: per-IP, then all-guests daily limit.
  if (guest && !(await consumeGuestQuota(store, guestIp ?? UNKNOWN_IP, "jobs", isoNow(deps)))) {
    deps.log.info("guest job limit reached", { conversationId });
    await sayToUser(deps, ctx, renderExtraTemplate("guest_limit", plan.language));
    return;
  }

  const job = await createJob(deps, conversation, user.userId, plan, guest);
  if (!(await store.claimConversation(conversationId, job.jobId, isoNow(deps)))) {
    // Another message started a job on this conversation first.
    await endJob(deps, job, "ABORTED", {
      failure: { code: "SUPERSEDED", reason: "Another job claimed the conversation first" },
      startNext: false,
    });
    await sayToUser(deps, ctx, renderUserTemplate("holding", plan.language));
    return;
  }
  await logEvent(deps, job.jobId, "router", "PLAN", ctx.mask(job.plan.goal), {
    task_type: plan.task_type,
    site_id: plan.site_id,
    flow: plan.flow,
    fields_needed: plan.fields_needed,
    attempts,
  });

  if ((await tryStartJob(deps, job.jobId)) === "busy") {
    await logEvent(deps, job.jobId, "system", "QUEUED", "Waiting for the job that holds the Instinct lock");
    await sayToUser(deps, { ...ctx, jobId: job.jobId }, renderExtraTemplate("queued", plan.language));
  }
}

/**
 * Chat after the last finished job (so "thanks" doesn't re-plan it), as the LLM may
 * see it: OTP/captcha/consent prompts and replies of recent jobs hidden, profile
 * values masked, ID numbers hidden, and codes typed near a code prompt hidden. The
 * extractor gets the same chat with codes kept (it needs ordinary values).
 */
async function planningChat(
  deps: EngineDeps,
  conversation: ConversationRecord,
  ctx: Ctx,
): Promise<{ planner: ChatLine[]; extractor: ChatLine[] }> {
  const { store } = deps;
  const start = conversation.contextStartSk;
  const recent = await store.lastMessages(conversation.conversationId, PLANNING_CHAT_MESSAGES + EARLIER_MESSAGES);
  const window = recent.filter((m) => !start || m.sk > start).slice(-PLANNING_CHAT_MESSAGES);
  // Jobs that spoke in (or just before) the window: their logs say which messages were code-handled.
  const jobIds = [...new Set(recent.map((m) => m.jobId).filter((id): id is string => !!id))].slice(-MAX_JOBS_CHECKED);
  const history: CodeHistory = { hiddenSks: new Set(), codeTimes: [] };
  for (const jobId of jobIds) {
    const [job, events] = await Promise.all([store.getJob(jobId), store.listEvents(jobId)]);
    codeHistory(job, events, history);
  }
  return {
    planner: chatForLlm(window, ctx, history),
    extractor: chatForLlm(window, ctx, history, { codes: false }),
  };
}

/** ID numbers the planner copied from the chat never reach Instinct (WhatsApp) or the job log. */
function withoutIds(plan: PlanningOutput): PlanningOutput {
  return {
    ...plan,
    goal: redactIds(plan.goal),
    free_text: Object.fromEntries(Object.entries(plan.free_text).map(([label, text]) => [label, redactIds(text)])),
  };
}

async function createJob(
  deps: EngineDeps,
  conversation: ConversationRecord,
  userId: string,
  plan: PlanningOutput,
  guest: boolean,
): Promise<JobRecord> {
  const now = isoNow(deps);
  for (let i = 0; i < JOB_ID_TRIES; i++) {
    const job: JobRecord = {
      jobId: newJobId(),
      conversationId: conversation.conversationId,
      userId,
      // Only guest jobs carry the flag, so owner job records stay as they were.
      ...(guest ? { guest: true } : {}),
      status: "QUEUED",
      plan: withoutIds(plan),
      pending: null,
      counters: { routerExchanges: 0, helpCount: 0, retryCount: 0 },
      screenshots: [],
      result: null,
      failure: null,
      stagesSent: [],
      chatStartSk: conversation.contextStartSk,
      sentAt: null,
      lastInstinctAt: null,
      lastUserAt: null,
      lastStageAt: null,
      verifyingSince: null,
      createdAt: now,
      updatedAt: now,
    };
    if (await deps.store.createJob(job)) return job;
  }
  throw new Error(`Could not create a unique job id in ${JOB_ID_TRIES} tries`);
}
