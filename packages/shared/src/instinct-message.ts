// Appendix B: the task message sent to Instinct.
//
// buildInstinctTaskTemplate() produces the message with {{field}} placeholders
// (this is what gets logged as TASK_SENT). renderInstinctTask() also fills it
// from the profile, which is what actually goes to WhatsApp.

import { INSTINCT_TASK_RULES } from "../prompts/index.js";
import { VAULT_PHRASE } from "./constants.js";
import { fillPlaceholders, neutralizePlaceholders } from "./placeholders.js";
import type { PlanningOutput } from "./schemas.js";
import { normalizeFieldName, vaultFieldFor } from "./vault.js";

type TaskPlan = Pick<
  PlanningOutput,
  "goal" | "authority" | "region" | "start_url" | "flow" | "steps" | "fields_needed" | "free_text" | "expected_output"
>;

/** Text from the LLM or the user: no placeholders, no line breaks inside a one-line field. */
function clean(text: string, oneLine = true): string {
  const t = neutralizePlaceholders(text).trim();
  return oneLine ? t.replace(/\s*\n+\s*/g, " ") : t;
}

export function formatRegion(region: TaskPlan["region"]): string {
  return [region.city, region.district, region.state]
    .map((s) => clean(s ?? ""))
    .filter(Boolean)
    .join(", ");
}

/** "full_name: {{full_name}}; aadhaar: use the one saved in your vault" */
export function formatDetails(fieldsNeeded: readonly string[]): string {
  const names = [...new Set(fieldsNeeded.map(normalizeFieldName).filter((n) => /^[a-z][a-z0-9_]*$/.test(n)))];
  if (names.length === 0) return "none";
  return names
    .map((name) => {
      const vault = vaultFieldFor(name);
      return vault ? `${vault}: ${VAULT_PHRASE}` : `${name}: {{${name}}}`;
    })
    .join("; ");
}

function formatFreeText(freeText: Record<string, string>): string {
  const entries = Object.entries(freeText)
    .map(([label, text]) => [clean(label), clean(text, false)] as const)
    .filter(([label, text]) => label && text);
  if (entries.length === 0) return "none";
  if (entries.length === 1) return `${entries[0]![0]}: ${entries[0]![1]}`;
  return "\n" + entries.map(([label, text]) => `${label}: ${text}`).join("\n");
}

/** The Appendix B message with {{field}} placeholders still in DETAILS. Safe to log. */
export function buildInstinctTaskTemplate(jobId: string, plan: TaskPlan): string {
  if (!/^[A-Z0-9]{4,12}$/.test(jobId)) throw new Error(`Invalid job id: ${jobId}`);
  const authority = clean(plan.authority);
  const region = formatRegion(plan.region);
  const site = plan.start_url ? clean(plan.start_url) : `Find the official site for: ${authority}`;
  const steps = plan.steps.map((s) => clean(s)).filter(Boolean);
  const header = [
    `[JOB ${jobId}] Government website task for a citizen.`,
    `GOAL: ${clean(plan.goal)}`,
    `SITE: ${site} | ${authority}${region ? `, ${region}` : ""}`,
    `FLOW: ${plan.flow.join(" → ")}`,
    `KNOWN STEPS (may be outdated): ${steps.length ? steps.join("; ") : "none"}`,
    `DETAILS: ${formatDetails(plan.fields_needed)}`,
    `TEXT TO USE: ${formatFreeText(plan.free_text)}`,
    `RETURN: ${clean(plan.expected_output)}`,
  ];
  return `${header.join("\n")}\n\n${INSTINCT_TASK_RULES}`;
}

export interface RenderedInstinctTask {
  /** With {{field}} placeholders. Log this one. */
  template: string;
  /** Filled from the profile. Send this one; never log it. */
  message: string;
  /** Profile fields the plan needs but the user hasn't saved. Don't send while non-empty. */
  missing: string[];
}

export function renderInstinctTask(
  jobId: string,
  plan: TaskPlan,
  profile: Record<string, string | undefined>,
): RenderedInstinctTask {
  const template = buildInstinctTaskTemplate(jobId, plan);
  const filled = fillPlaceholders(template, profile);
  return { template, message: filled.text, missing: filled.missing };
}
