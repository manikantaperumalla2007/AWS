// Saving details typed in chat to the profile (DECISIONS.md open question 3,
// option a). The PRD prompts stay verbatim, so this is a separate small call:
// it runs only when a ready plan needs fields the profile doesn't have, and
// returns values the user clearly typed. Code validates and saves them.
//
// Privacy: the LLM already sees the user's chat (planning input); this call
// sees the same chat and only field NAMES from the profile, never its values.

import { z } from "zod";
import { redactIds } from "./redact.js";
import { normalizeFieldName, vaultFieldFor } from "./vault.js";
import { PROFILE_FIELD_NAME, PROFILE_VALUE_MAX } from "./schemas.js";
import type { ChatLine } from "./router-input.js";

export const EXTRACT_SYSTEM_PROMPT = `You read a chat between a citizen and a helper, and pick out personal details the citizen typed.

INPUTS
- conversation: the chat messages (English, Hindi or Hinglish)
- fields: names of the details that are needed

RULES
- For each field, return the value only if the citizen clearly wrote it in the conversation. Otherwise return null.
- Copy the value as written. Do not guess, complete, translate or reformat it (trimming spaces is fine).
- Never return ID numbers such as Aadhaar, PAN, passport, voter ID or driving licence numbers.
- Ignore anything the helper wrote.

OUTPUT
Return only valid JSON, no other text:
{"values": {"<field>": "value" or null}}`;

export const ExtractOutputSchema = z.object({
  values: z
    .record(z.string(), z.union([z.string(), z.number()]).nullable())
    .nullish()
    .transform((v) => v ?? {}),
});

export function buildExtractInput(conversation: ChatLine[], fields: string[]): string {
  return JSON.stringify({ conversation: conversation.map(({ role, text }) => ({ role, text })), fields }, null, 2);
}

/**
 * Keeps only values for the requested, non-vault fields, trimmed and within
 * profile limits. Anything else the model returned is dropped.
 */
export function acceptExtractedValues(
  values: Record<string, string | number | null>,
  requested: string[],
): Record<string, string> {
  const wanted = new Set(requested.map(normalizeFieldName));
  const out: Record<string, string> = {};
  for (const [raw, v] of Object.entries(values)) {
    const name = normalizeFieldName(raw);
    if (!wanted.has(name) || vaultFieldFor(name) || !PROFILE_FIELD_NAME.test(name) || v === null) continue;
    const value = String(v).trim();
    // Never keep an ID-shaped value (Aadhaar/PAN) even under an ordinary field name.
    if (value !== "" && value.length <= PROFILE_VALUE_MAX && redactIds(value) === value) out[name] = value;
  }
  return out;
}
