// Section 5.6: block any assistant message that leaks internals.
//
// Matching follows the proposal in DECISIONS.md (open question 4): protocol
// prefixes and failure codes match only as UPPERCASE whole words, so ordinary
// text such as "your payment failed" or "Status: registered" is not blocked;
// Instinct / router / JSON match as whole words in any case. Any brace blocks.

import { FAILURE_CODES } from "./constants.js";

const RULES: ReadonlyArray<readonly [label: string, re: RegExp]> = [
  ["{ or }", /[{}]/],
  ["NEED_INPUT", /NEED_INPUT/i],
  ["STATUS:", /\bSTATUS\s*:/],
  ["DONE:", /\bDONE\s*:/],
  ["FAILED", /\bFAILED\b/],
  ["IMPROVISED:", /\bIMPROVISED\s*:/],
  ["PAYMENT_READY", /\bPAYMENT_READY\b/i],
  ...FAILURE_CODES.map((code) => [code, new RegExp(`\\b${code}\\b`)] as const),
  ["Instinct", /\binstinct\b/i],
  ["router", /\brouter\b/i],
  ["JSON", /\bjson\b/i],
];

export interface LeakCheckResult {
  blocked: boolean;
  /** Labels of the rules that matched, for the LEAK_BLOCKED job event. */
  matches: string[];
}

export function checkLeak(text: string): LeakCheckResult {
  const matches = RULES.filter(([, re]) => re.test(text)).map(([label]) => label);
  return { blocked: matches.length > 0, matches };
}
