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
  "final_done",
  "final_done_no_ref",
  "final_failed",
  "guest_lookup_only",
  "guest_limit",
  "guest_confirm_submit",
  "guest_code_only",
  "guest_busy",
] as const;
export type ExtraTemplateKey = (typeof EXTRA_TEMPLATE_KEYS)[number];

const EXTRA_TEMPLATES_EN: Record<ExtraTemplateKey, string> = {
  queued: "Got it. I'm finishing another request first, then I'll start on yours.",
  need_details: "To do this I need a few details: {fields}. Can you send them?",
  stuck: "I'm stuck going back and forth with the website. Should I keep trying, or stop here?",
  timeout_instinct: "The website stopped responding, so I've stopped for now. Message me when you want me to try again.",
  payment_no_details: "Everything's filled in. The last step is the payment, which you'll need to do on the website yourself.",
  error: "Sorry, something went wrong on my side. Please try again in a minute.",
  final_done: "It's done. Your reference number is {ref}. Screenshots are attached for your records.",
  final_done_no_ref: "It's done. Screenshots are attached for your records.",
  final_failed: "I couldn't finish this on the website. Message me when you want me to try again.",
  // Public guest mode (docs/GUEST-MODE.md).
  guest_lookup_only:
    "In the public version I can't do this one: it needs an ID number like Aadhaar, a password login or a document upload. I can check a challan, file a complaint or check a status using your own details.",
  guest_limit: "The public demo has reached today's limit. Please try again tomorrow.",
  guest_confirm_submit: 'Before I submit, please check these details: "{text}". Reply yes to submit, or no to stop.',
  guest_code_only: "Please send only the code, with no other words.",
  guest_busy: "The public version is busy with another visitor's request right now. Please try again in a few minutes.",
};

const EXTRA_TEMPLATES_HINGLISH: Record<ExtraTemplateKey, string> = {
  queued: "Samajh gaya. Pehle ek aur kaam khatam kar raha hoon, phir aapka shuru karunga.",
  need_details: "Iske liye kuch details chahiye: {fields}. Bhej doge?",
  stuck: "Website pe baar baar atak raha hoon. Aage try karun ya yahin rok dun?",
  timeout_instinct: "Website jawab nahi de rahi, isliye abhi ruk gaya. Jab dobara try karna ho, message kar dena.",
  payment_no_details: "Sab bhar diya hai. Bas payment baaki hai, woh aapko website pe khud karna hoga.",
  error: "Sorry, mere side kuch gadbad ho gayi. Ek minute baad phir try karna.",
  final_done: "Ho gaya. Aapka reference number {ref} hai. Screenshots aapke records ke liye bheje hain.",
  final_done_no_ref: "Ho gaya. Screenshots aapke records ke liye bheje hain.",
  final_failed: "Website pe ye kaam poora nahi ho paaya. Jab dobara try karna ho, message kar dena.",
  guest_lookup_only:
    "Public version mein ye kaam nahi ho sakta: isme Aadhaar jaisa ID number, password login ya document upload chahiye. Main aapki apni details se challan check, complaint ya status check kar sakta hoon.",
  guest_limit: "Public demo ki aaj ki limit poori ho gayi hai. Kal phir try karna.",
  guest_confirm_submit: 'Submit karne se pehle ye details check kar lijiye: "{text}". Submit karna hai to yes likhiye, rokna hai to no.',
  guest_code_only: "Sirf code bhejiye, aur kuch mat likhiye.",
  guest_busy: "Public version abhi kisi aur visitor ka kaam kar raha hai. Kuch minute baad phir try kijiye.",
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
// Section 5.5: consent answers (keyword check).
// ---------------------------------------------------------------------------

// Word boundaries that also work for Devanagari (\b only knows ASCII word characters).
const B = "(?<![\\p{L}\\p{M}\\p{N}])";
const E = "(?![\\p{L}\\p{M}\\p{N}])";
const YES = new RegExp(
  `${B}(?:yes|yeah|yep|haan|han|haa|ha|ji|haanji|ok|okay|okk|agree|agreed|accept|accepted|sure|go ahead|proceed|theek|thik|chalega|kar do|kardo|continue|हाँ|हां|हा|जी|ठीक|बिल्कुल|सहमत)${E}|👍|✅|👌`,
  "iu",
);
// Refusals, "not yet" and "why". English negations in every spelling a phone
// produces: don't, don’t (curly apostrophe), dont, cannot.
const NO = new RegExp(
  `${B}(?:no|not|cannot|never|refuse|nope|nah|nahi|nahin|nhi|nai|mat|why|kyu|kyun|kyon|\\p{L}+n['’]t|(?:do|does|did|ca|wo|is|are|was|should|would|could)nt|disagree|cancel|stop|wait|hold on|later|baad|ruk|ruko|rukiye|rukna|mana|reject|नहीं|नही|मत|ना|असहमत|रुक|रुको|रुकिए|रुकिये)${E}|👎|❌`,
  "iu",
);
// "y" is a yes only as the whole reply; inside a sentence it is usually "why".
const BARE_Y = /^\s*y\s*[.!]*\s*$/i;
// A sentence ending in "?" asks something ("should I agree?"): its words are not an answer.
const QUESTION = /[^.!?।\n]*[?？]/g;

/**
 * Agreement needs a yes-word outside a question and no no-word anywhere;
 * anything unclear counts as "no" (safer).
 */
export function isConsentAgreement(text: string): boolean {
  if (NO.test(text)) return false;
  return BARE_Y.test(text) || YES.test(text.replace(QUESTION, " "));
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
  // "Rs" must start a word ("24 hours 30 minutes" is not Rs 30); the number must not end in a comma.
  const amount = /(?:(?<!\p{L})(?:rs\.?|inr)|₹)\s*(\d+(?:,\d+)*(?:\.\d{1,2})?)/iu.exec(text)?.[1];
  // Trailing punctuation and WhatsApp bold markers are not part of the link.
  const link = /https?:\/\/[^\s<>"')\]]+/i.exec(text)?.[0]?.replace(/[.,;:*]+$/, "");
  // The reference must contain a digit, so "Application submitted" doesn't yield "submitted".
  const ref = /\b(?:ref(?:erence)?|application|txn|transaction|order)(?:\s*(?:no\.?|number|id))?\s*[:#\-]?\s*((?=[A-Za-z0-9\/\-]*\d)[A-Za-z0-9][A-Za-z0-9\/\-]{3,})/i.exec(
    text,
  )?.[1];
  return { ...(amount ? { amount } : {}), ...(link ? { link } : {}), ...(ref ? { ref } : {}) };
}
