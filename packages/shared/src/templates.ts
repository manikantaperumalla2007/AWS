// Appendix E: fixed user-facing messages (no LLM) and Section 5.4 progress stages.

import type { Language, NeedType, Stage } from "./constants.js";
import { STAGES } from "./constants.js";

export const USER_TEMPLATE_KEYS = [
  "otp",
  "captcha",
  "consent",
  "payment",
  "stage.started",
  "stage.logging_in",
  "stage.filling",
  "stage.submitting",
  "stage.slow",
  "holding",
  "timeout_user",
  "leak_fallback",
] as const;
export type UserTemplateKey = (typeof USER_TEMPLATE_KEYS)[number];

type TemplateTable = Record<UserTemplateKey, string>;

/** Appendix E, English column (verbatim). */
export const TEMPLATES_EN: TemplateTable = {
  otp: "The website just sent an OTP to your number ending {last4}. Can you share it? It expires in a few minutes.",
  captcha: "The website wants you to type the text in this image. What does it say?",
  consent: 'Before submitting, the website asks you to agree to this: "{text}". Okay to go ahead?',
  payment:
    "Everything's filled in. The last step is paying Rs {amount}; you can do that here: {link}. Reference: {ref}.",
  "stage.started": "On it, opening the website now.",
  "stage.logging_in": "Logging in to your account...",
  "stage.filling": "Filling in your details...",
  "stage.submitting": "Submitting it now...",
  "stage.slow": "The website's slow today, still working on it.",
  holding: "Still working on it, I'll update you shortly.",
  timeout_user: "I didn't hear back, so I've stopped. Just message me when you're ready to try again.",
  leak_fallback: "Give me a moment, checking something...",
};

/** Appendix E, Hinglish column (verbatim). Also used for "hi". */
export const TEMPLATES_HINGLISH: TemplateTable = {
  otp: "Website ne aapke number {last4} pe OTP bheja hai. Bata doge? Kuch minute mein expire ho jayega.",
  captcha: "Website ek captcha maang rahi hai. Is image mein kya likha hai?",
  consent: 'Submit se pehle website ye maan\'ne ko bol rahi hai: "{text}". Aage badhein?',
  payment:
    "Sab bhar diya hai. Bas Rs {amount} ka payment baaki hai, yahan se kar sakte ho: {link}. Reference: {ref}.",
  "stage.started": "Kaam shuru, website khol rahe hain.",
  "stage.logging_in": "Aapke account mein login kar rahe hain...",
  "stage.filling": "Aapki details bhar rahe hain...",
  "stage.submitting": "Ab submit kar rahe hain...",
  "stage.slow": "Website aaj slow hai, kaam chal raha hai.",
  holding: "Abhi kaam chal raha hai, thodi der mein batata hoon.",
  timeout_user: "Aapka jawab nahi aaya, isliye ruk gaya. Jab ready ho, message kar dena.",
  leak_fallback: "Ek minute, kuch check kar raha hoon...",
};

function tableFor(language: Language | null | undefined): TemplateTable {
  return language === "hi" || language === "hinglish" ? TEMPLATES_HINGLISH : TEMPLATES_EN;
}

/**
 * Renders a fixed user message. Throws if a {var} in the template has no value,
 * except {last4}: without it the phrase "ending {last4}" (English) or "{last4}"
 * (Hinglish) is dropped, as Appendix E says.
 */
export function renderUserTemplate(
  key: UserTemplateKey,
  language: Language | null | undefined,
  vars: Record<string, string | undefined> = {},
): string {
  let text = tableFor(language)[key];
  const last4 = vars["last4"]?.trim();
  if (!last4) text = text.replace(" ending {last4}", "").replace(" {last4}", "");
  return text.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = name === "last4" ? last4 : vars[name]?.trim();
    if (!value) throw new Error(`Template "${key}" needs a value for {${name}}`);
    return value;
  });
}

/**
 * Last 4 digits of a masked phone number in Instinct's text, e.g.
 * "XXXXXX4821", "******4821", "+91-XXXXX-X4821", "ending 4821".
 * Returns undefined if no masked number with 4 visible digits is found.
 */
export function extractLast4(text: string): string | undefined {
  const ending = /\bending(?:\s+(?:with|in))?\s*[:\-]?\s*(\d{4})\b/i.exec(text);
  if (ending) return ending[1];
  const masked = /(?<![A-Za-z])(?:[xX*•●]-?){2,}(\d{4})\b/.exec(text);
  return masked?.[1];
}

// ---------------------------------------------------------------------------
// Progress stages (Section 5.4)
// ---------------------------------------------------------------------------

const STAGE_PATTERNS: Array<[Stage, RegExp]> = [
  ["submitting", /\bsubmit(?:s|ting|ted)?\b/i],
  ["filling", /\b(?:fill(?:s|ing|ed)?|forms?|enter(?:s|ing|ed)?)\b/i],
  ["logging_in", /\b(?:log(?:ging)?[\s-]?in|login|sign(?:ing)?[\s-]?in)\b/i],
];

/** Order used to avoid going "backwards" (e.g. "Logging in" after "Filling"). */
const STAGE_ORDER: Record<Stage, number> = Object.fromEntries(STAGES.map((s, i) => [s, i])) as Record<Stage, number>;

/** The stage an Instinct event suggests, or null. Picks the furthest stage if several match. */
export function stageForEvent(event: { kind: string; needType?: NeedType; text?: string }): Stage | null {
  if (event.kind === "NEED_INPUT") {
    if (event.needType === "OTP") return "logging_in";
    if (event.needType === "CONFIRM_SUBMIT") return "submitting";
    return null;
  }
  if (event.kind === "STATUS" && event.text) {
    for (const [stage, re] of STAGE_PATTERNS) if (re.test(event.text)) return stage;
  }
  return null;
}

/**
 * The stage message to send now, or null. Each stage is sent at most once per
 * job, and never one that comes before a stage already sent ("slow" is exempt).
 */
export function nextStageToSend(
  event: { kind: string; needType?: NeedType; text?: string },
  stagesSent: readonly Stage[],
): Stage | null {
  const stage = stageForEvent(event);
  if (!stage || stagesSent.includes(stage)) return null;
  const furthest = Math.max(-1, ...stagesSent.filter((s) => s !== "slow").map((s) => STAGE_ORDER[s]));
  return STAGE_ORDER[stage] > furthest ? stage : null;
}
