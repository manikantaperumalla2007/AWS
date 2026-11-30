// Pattern-based redaction for text a USER typed, before it reaches the LLM or a
// job event (PRD Section 7). Profile values are masked separately (by value);
// this catches what isn't in the profile: vault-only ID numbers volunteered in
// chat, and one-time codes typed outside the OTP/captcha path.
//
// ID patterns that look like ordinary reference or consumer numbers are only
// redacted when the text also names the document, so a 12-digit electricity
// consumer number isn't hidden from the planner by mistake.

const ID_HIDDEN = "[ID hidden]";
const CODE_HIDDEN = "[code hidden]";

// Verhoeff checksum (UIDAI uses it for the last Aadhaar digit).
const D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function verhoeffValid(digits: string): boolean {
  let c = 0;
  const rev = digits.split("").reverse();
  for (let i = 0; i < rev.length; i++) c = D[c]![P[i % 8]![Number(rev[i])]!]!;
  return c === 0;
}

/**
 * Aadhaar: 12 digits, first digit 2-9. Three groups of four ("2345 6789 0124",
 * also with dashes, dots or doubled spaces) are always redacted.
 */
const AADHAAR_GROUPED = /(?<![\p{N}])[2-9]\d{3}[ \t\u00A0.\-]{1,3}\d{4}[ \t\u00A0.\-]{1,3}\d{4}(?![\p{N}])/gu;
const AADHAAR_PLAIN = /(?<![\p{N}])[2-9]\d{11}(?![\p{N}])/gu;
const PAN = /(?<![\p{L}\p{N}])[A-Za-z]{5}\d{4}[A-Za-z](?![\p{L}\p{N}])/gu;
const EPIC = /(?<![\p{L}\p{N}])[A-Za-z]{3}\d{7}(?![\p{L}\p{N}])/gu;
const DRIVING_LICENCE = /(?<![\p{L}\p{N}])[A-Za-z]{2}[ \-]?\d{2}[ \-]?(?:19|20)\d{2}[ \-]?\d{7}(?![\p{L}\p{N}])/gu;
const PASSPORT = /(?<![\p{L}\p{N}])[A-Za-z][1-9]\d{6}(?![\p{L}\p{N}])/gu;

const MENTIONS = {
  aadhaar: /aadh?a+r|adhaa?r|\buid\b|आधार/iu,
  epic: /voter|\bepic\b|मतदाता/iu,
  licence: /licen[cs]e|\bdl\b|लाइसेंस/iu,
  passport: /passport|पासपोर्ट/iu,
};

/** Hides vault-only ID numbers (Aadhaar, PAN, voter ID, driving licence, passport). */
export function redactIds(text: string): string {
  let out = text.replace(AADHAAR_GROUPED, ID_HIDDEN).replace(PAN, ID_HIDDEN);
  if (MENTIONS.aadhaar.test(text)) out = out.replace(AADHAAR_PLAIN, (m) => (verhoeffValid(m) ? ID_HIDDEN : m));
  if (MENTIONS.epic.test(text)) out = out.replace(EPIC, ID_HIDDEN);
  if (MENTIONS.licence.test(text)) out = out.replace(DRIVING_LICENCE, ID_HIDDEN);
  if (MENTIONS.passport.test(text)) out = out.replace(PASSPORT, ID_HIDDEN);
  return out;
}

/** A 4-8 character token that looks like a one-time code (has a digit). */
const CODE_TOKEN = /(?<![\p{L}\p{N}])(?=[A-Za-z0-9]{0,7}\d)[A-Za-z0-9]{4,8}(?![\p{L}\p{N}])/gu;

/** True if the whole message is essentially just a code (e.g. "482913", "otp is 4829", "sorry 482931"). */
export function looksLikeCodeReply(text: string): boolean {
  const t = text.trim();
  if (t.length > 40) return false;
  const codes = t.match(CODE_TOKEN) ?? [];
  return codes.length >= 1 && codes.length <= 2;
}

/**
 * Just the code in a reply, or null when there isn't exactly one. Used for
 * public guests, whose reply must never reach Instinct as free text (it would
 * be read as coordinator instructions). OTP: 4-8 digits. Captcha: the whole
 * reply when it is one short alphanumeric word, else a single code token.
 */
export function extractCode(text: string, type: "OTP" | "CAPTCHA"): string | null {
  const t = text.trim();
  if (t.length > 40) return null;
  if (type === "OTP") {
    const otps = t.match(/(?<!\d)\d{4,8}(?!\d)/g) ?? [];
    return otps.length === 1 ? otps[0]! : null;
  }
  if (/^[A-Za-z0-9]{3,10}$/.test(t)) return t;
  const codes = t.match(CODE_TOKEN) ?? [];
  return codes.length === 1 ? codes[0]! : null;
}

/**
 * Text a user typed, made safe for the LLM / job log. With `codes`, code-like
 * tokens are hidden too (use while an OTP/captcha prompt is open or was just answered).
 */
export function redactUserText(text: string, opts: { codes?: boolean } = {}): string {
  const ids = redactIds(text);
  return opts.codes ? ids.replace(CODE_TOKEN, CODE_HIDDEN) : ids;
}

/** Words in a NEED_INPUT[INFO/CHOICE/HELP] or untagged message that mean "send me the OTP / captcha". */
export function asksForCode(text: string): "OTP" | "CAPTCHA" | null {
  const otp = /\b(otp|one[\s-]?time\s+(pass(word|code)?|code)|verification\s+code)\b/i;
  const otpAsk = /\b(send|share|provide|enter|need|needed|required|give|tell|what\s+is|sent\s+to|received)\b/i;
  const captcha = /\bcaptcha\b/i;
  const captchaAsk = /\b(read|type|enter|what\s+does|unable|can['’]?t|cannot|couldn['’]?t|text\s+in|tell\s+me)\b/i;
  if (captcha.test(text) && captchaAsk.test(text)) return "CAPTCHA";
  if (otp.test(text) && otpAsk.test(text)) return "OTP";
  return null;
}
