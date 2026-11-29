// Section 7 enforcement for text that comes from outside the engine.
//
// Instinct echoes details back (CONFIRM_SUBMIT lists every field and value)
// and users type them in chat. Before such text is written to the job log or
// shown to the supervisor, saved profile values are swapped back to their
// {{field}} placeholders. Values stay out of the job log and the LLM, and the
// supervisor can still see that a summary matches the profile.

import { isVaultOnlyField } from "@govagent/shared";

/** Shorter values (e.g. "Yes", "NA") would mask ordinary words. */
const MIN_VALUE_LENGTH = 4;

export type Masker = (text: string) => string;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

export function profileMasker(profile: Record<string, string | undefined>): Masker {
  const fieldByValue = new Map<string, string>();
  for (const [field, raw] of Object.entries(profile).sort(([a], [b]) => a.localeCompare(b))) {
    const value = (raw ?? "").trim().toLowerCase();
    if (value.length >= MIN_VALUE_LENGTH && !isVaultOnlyField(field) && !fieldByValue.has(value)) {
      fieldByValue.set(value, field);
    }
  }
  if (fieldByValue.size === 0) return (text) => text;
  // Longest first so "12 MG Road, Pune" wins over "Pune"; whole tokens only,
  // so a value is not masked inside a longer number or word.
  const alternatives = [...fieldByValue.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}])`, "giu");
  return (text) => text.replace(re, (m) => `{{${fieldByValue.get(m.toLowerCase()) ?? "saved_detail"}}}`);
}

/** Applies a masker to every string inside a JSON-like value. */
export function maskDeep(value: unknown, mask: Masker): unknown {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, mask));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, mask)]));
  }
  return value;
}
