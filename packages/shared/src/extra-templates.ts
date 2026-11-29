// Fixed user messages the PRD needs but Appendix E doesn't list (Section 5.7
// "plain-language message", queued jobs, missing details, forced limits,
// errors). Same style and rules as Appendix E: no LLM, no internals.

import type { Language } from "./constants.js";

export const EXTRA_TEMPLATE_KEYS = [
  "queued",
  "need_details",
  "stuck",
  "timeout_instinct",
  "payment_no_details",
  "error",
] as const;
export type ExtraTemplateKey = (typeof EXTRA_TEMPLATE_KEYS)[number];

export const EXTRA_TEMPLATES_EN: Record<ExtraTemplateKey, string> = {
  queued: "Got it. I'm finishing another request first, then I'll start on yours.",
  need_details: "To do this I need a few details: {fields}. Can you send them?",
  stuck: "I'm stuck going back and forth with the website. Should I keep trying, or stop here?",
  timeout_instinct: "The website stopped responding, so I've stopped for now. Message me when you want me to try again.",
  payment_no_details: "Everything's filled in. The last step is the payment, which you'll need to do on the website yourself.",
  error: "Sorry, something went wrong on my side. Please try again in a minute.",
};

export const EXTRA_TEMPLATES_HINGLISH: Record<ExtraTemplateKey, string> = {
  queued: "Samajh gaya. Pehle ek aur kaam khatam kar raha hoon, phir aapka shuru karunga.",
  need_details: "Iske liye kuch details chahiye: {fields}. Bhej doge?",
  stuck: "Website pe baar baar atak raha hoon. Aage try karun ya yahin rok dun?",
  timeout_instinct: "Website jawab nahi de rahi, isliye abhi ruk gaya. Jab dobara try karna ho, message kar dena.",
  payment_no_details: "Sab bhar diya hai. Bas payment baaki hai, woh aapko website pe khud karna hoga.",
  error: "Sorry, mere side kuch gadbad ho gayi. Ek minute baad phir try karna.",
};

export function renderExtraTemplate(
  key: ExtraTemplateKey,
  language: Language | null | undefined,
  vars: Record<string, string | undefined> = {},
): string {
  const table = language === "hi" || language === "hinglish" ? EXTRA_TEMPLATES_HINGLISH : EXTRA_TEMPLATES_EN;
  return table[key].replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = vars[name]?.trim();
    if (!value) throw new Error(`Template "${key}" needs a value for {${name}}`);
    return value;
  });
}

/** "consumer_number" -> "consumer number": a field name as everyday words (Appendix D: no field names). */
export function fieldLabel(name: string): string {
  return name.replace(/_+/g, " ").trim();
}

/** "a, b and c" (English) or "a, b aur c" (Hinglish). */
export function joinLabels(labels: string[], language: Language | null | undefined): string {
  const and = language === "hi" || language === "hinglish" ? "aur" : "and";
  if (labels.length <= 1) return labels.join("");
  return `${labels.slice(0, -1).join(", ")} ${and} ${labels[labels.length - 1]}`;
}

// ---------------------------------------------------------------------------
// Section 5.5: consent answers. Agreement needs a yes-word and no no-word.
// ---------------------------------------------------------------------------

const YES = /\b(yes|yeah|yep|y|haan|han|haa|ha|ji|haanji|ok|okay|okk|agree|agreed|sure|go ahead|proceed|theek|thik|chalega|kar do|kardo|continue)\b/i;
const NO = /\b(no|not|never|refuse|nope|nah|nahi|nahin|nai|mat|don'?t|do not|disagree|cancel|stop|ruko|mana|reject)\b/i;

export function isConsentAgreement(text: string): boolean {
  return YES.test(text) && !NO.test(text);
}

// ---------------------------------------------------------------------------
// PAYMENT_READY / NEED_INPUT[PAYMENT]: details for the payment template.
// ---------------------------------------------------------------------------

export interface PaymentDetails {
  amount?: string;
  link?: string;
  ref?: string;
}

export function extractPaymentDetails(text: string): PaymentDetails {
  const amount = /(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d{1,2})?)/i.exec(text)?.[1];
  const link = /https?:\/\/[^\s<>"')\]]+/i.exec(text)?.[0]?.replace(/[.,;:]+$/, "");
  const ref = /\b(?:ref(?:erence)?|application|txn|transaction|order)(?:\s*(?:no\.?|number|id))?\s*[:#\-]?\s*([A-Z0-9][A-Z0-9\/\-]{3,})/i.exec(
    text,
  )?.[1];
  return { ...(amount ? { amount } : {}), ...(link ? { link } : {}), ...(ref ? { ref } : {}) };
}
