// Section 7 enforcement for text that comes from outside the engine.
//
// Instinct echoes details back (CONFIRM_SUBMIT lists every field and value)
// and users type them in chat. Before such text is written to the job log or
// shown to the supervisor, saved profile values are swapped back to their
// {{field}} placeholders. Values stay out of the job log and the LLM, and the
// supervisor can still see that a summary matches the profile.
//
// Websites and Instinct rarely echo a value exactly as it was saved
// ("+919876543210", "1700 1234 5678", "ASHA  VERMA", an address re-punctuated),
// so values are matched by their digits or words, not as literal strings.

import { isVaultOnlyField } from "@govagent/shared";

/** Shorter values (e.g. "Yes", "NA") would mask ordinary words. */
const MIN_VALUE_LENGTH = 4;
/** A value made only of digits and separators, with at least this many digits, is matched as a number. */
const MIN_NUMBER_DIGITS = 6;
/** Separators inside a number: "98765 43210", "1700-1234-5678", "411.001", "12/34". */
const DIGIT_SEP = "[\\s.\\-/]{0,3}";
/** Separators between the words of a name or address: "ASHA  VERMA", "12, MG Road" (split on \s+ and [,.;:]). */
const WORD_SEP = "[\\s,.;:]+";

export type Masker = (text: string) => string;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/**
 * The regex source for one saved value (no capturing groups), and a key under
 * which two spellings of the same value count as one. null: too short to mask.
 */
function valuePattern(value: string): { key: string; source: string } | null {
  if (value.length < MIN_VALUE_LENGTH) return null;
  if (/^\+?[\d\s.\-/]+$/.test(value)) {
    let digits = value.replace(/\D/g, "");
    if (digits.length >= MIN_NUMBER_DIGITS) {
      // A mobile saved with its country or trunk prefix is matched by its 10 digits.
      if (value.startsWith("+91") && digits.length === 12) digits = digits.slice(2);
      else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
      const body = digits.split("").join(DIGIT_SEP);
      // The prefix is part of the match, so "+919876543210" isn't missed for starting with a digit.
      const prefix = digits.length === 10 ? `(?:\\+?91${DIGIT_SEP}|0${DIGIT_SEP})?` : "";
      return { key: `#${digits}`, source: `(?<!\\p{N})${prefix}${body}(?!\\p{N})` };
    }
  }
  const words = value.toLowerCase().split(/[\s,.;:]+/).filter(Boolean);
  if (words.length === 0) return null;
  return {
    key: words.join(" "),
    source: `(?<![\\p{L}\\p{N}])${words.map(escapeRegExp).join(WORD_SEP)}(?![\\p{L}\\p{N}])`,
  };
}

export function profileMasker(profile: Record<string, string | undefined>): Masker {
  const entries: Array<{ field: string; source: string; length: number }> = [];
  const seen = new Set<string>();
  for (const [field, raw] of Object.entries(profile).sort(([a], [b]) => a.localeCompare(b))) {
    if (isVaultOnlyField(field)) continue;
    const value = (raw ?? "").trim();
    const pattern = valuePattern(value);
    if (!pattern || seen.has(pattern.key)) continue;
    seen.add(pattern.key);
    entries.push({ field, source: pattern.source, length: value.length });
  }
  if (entries.length === 0) return (text) => text;
  // Longest first so "12 MG Road, Pune" wins over "Pune"; whole numbers and
  // words only, so a value is not masked inside a longer number or word.
  entries.sort((a, b) => b.length - a.length);
  const re = new RegExp(entries.map((e) => `(${e.source})`).join("|"), "giu");
  return (text) =>
    text.replace(re, (...args: unknown[]) => {
      const i = args.slice(1, entries.length + 1).findIndex((g) => g !== undefined);
      return `{{${entries[i]?.field ?? "saved_detail"}}}`;
    });
}

/**
 * Applies a masker to every string inside a JSON-like value. Numbers are masked
 * too (a DONE may echo the consumer number as a number); integers beyond
 * Number.MAX_SAFE_INTEGER and non-finite numbers become strings, which DynamoDB
 * can store (it rejects them as numbers).
 */
export function maskDeep(value: unknown, mask: Masker): unknown {
  if (typeof value === "string") return mask(value);
  if (typeof value === "number" || typeof value === "bigint") {
    const text = String(value);
    const masked = mask(text);
    if (masked !== text) return masked;
    const storable = typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
    return storable ? value : text;
  }
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, mask));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, mask)]));
  }
  return value;
}
