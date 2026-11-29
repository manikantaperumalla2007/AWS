// Builds the user-message JSON for the router's two modes. These are the only
// places where data is handed to the LLM, so the privacy rules live here:
// - profile VALUES never go in, only field names (Section 7);
// - vault-only fields are listed by name only;
// - OTP / CAPTCHA / CONSENT / PAYMENT events never reach the LLM (Section 5.2).

import {
  CODE_HANDLED_NEED_TYPES,
  LIMITS,
  VAULT_ONLY_FIELDS,
  type EventSource,
  type Language,
} from "./constants.js";
import type { JobCounters, PlanningOutput, SiteEntry } from "./schemas.js";
import { isVaultOnlyField } from "./vault.js";

export interface ChatLine {
  role: "user" | "assistant";
  text: string;
}

/** Names of saved profile fields (non-empty, not vault-only). Values are dropped. */
export function profileFieldNames(profile: Record<string, string | undefined>): string[] {
  return Object.entries(profile)
    .filter(([name, value]) => typeof value === "string" && value.trim() !== "" && !isVaultOnlyField(name))
    .map(([name]) => name)
    .sort();
}

export function registryForRouter(sites: SiteEntry[]) {
  return sites.map((s) => ({
    id: s.siteId,
    authority: s.authority,
    region: s.region,
    start_url: s.start_url,
    task_types: s.task_types,
    steps: s.steps,
    required_fields: s.required_fields,
    notes: s.notes,
  }));
}

/** User message for planning mode (Appendix A "INPUTS YOU RECEIVE"). */
export function buildPlanningInput(args: {
  conversation: ChatLine[];
  sites: SiteEntry[];
  profile: Record<string, string | undefined>;
  /** Code-detected language of the user's messages (detectLanguage); the planner should reply in it. */
  languageHint?: Language;
}): string {
  return JSON.stringify(
    {
      conversation: args.conversation.map(({ role, text }) => ({ role, text })),
      registry: registryForRouter(args.sites),
      profile_fields: profileFieldNames(args.profile),
      vault_only_fields: [...VAULT_ONLY_FIELDS],
      ...(args.languageHint ? { user_language: args.languageHint } : {}),
    },
    null,
    2,
  );
}

/** A job event as the supervisor sees it. */
export interface RouterEvent {
  from: EventSource;
  kind: string;
  text: string;
  meta?: Record<string, unknown>;
}

const REDACTED = "[handled by code, not shown]";

/** True for events that must never be shown to the LLM (Section 5.2), or that hold user secrets. */
export function isCodeOnlyEvent(e: RouterEvent): boolean {
  if (e.meta?.["sensitive"] === true) return true;
  if (e.kind === "PAYMENT_READY") return true;
  if (e.kind === "NEED_INPUT") {
    const t = e.meta?.["needType"];
    return typeof t === "string" && (CODE_HANDLED_NEED_TYPES as readonly string[]).includes(t);
  }
  return false;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

/** User message for supervisor mode (Appendix C "Supervisor input assembly"). */
export function buildSupervisorInput(args: {
  plan: PlanningOutput;
  language: Language;
  chat: ChatLine[];
  jobEvents: RouterEvent[];
  profile: Record<string, string | undefined>;
  counters: JobCounters;
  screenshotsCount: number;
  latestEvent: RouterEvent;
}): string {
  if (isCodeOnlyEvent(args.latestEvent)) {
    throw new Error(`Refusing to send a code-only event (${args.latestEvent.kind}) to the supervisor`);
  }
  const max = LIMITS.supervisorEventTextMax;
  const shown = (e: RouterEvent) => ({
    from: e.from,
    kind: e.kind,
    text: isCodeOnlyEvent(e) ? REDACTED : truncate(e.text, max),
    ...(e.meta && !isCodeOnlyEvent(e) ? { meta: e.meta } : {}),
  });
  return JSON.stringify(
    {
      plan: args.plan,
      language: args.language,
      chat_last_10: args.chat.slice(-LIMITS.supervisorChatMessages).map(({ role, text }) => ({ role, text })),
      job_events: args.jobEvents.map(shown),
      profile_fields: profileFieldNames(args.profile),
      vault_only_fields: [...VAULT_ONLY_FIELDS],
      counters: args.counters,
      screenshots_count: args.screenshotsCount,
      latest_event: shown(args.latestEvent),
    },
    null,
    2,
  );
}
