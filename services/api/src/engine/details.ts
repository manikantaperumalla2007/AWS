// Profile details a task needs: which are missing, asking for them, and
// saving the ones the user typed in chat (DECISIONS.md open question 3, a
// separate extractor call so the verbatim router prompts stay untouched).

import {
  EXTRACT_SYSTEM_PROMPT,
  ExtractOutputSchema,
  acceptExtractedValues,
  buildExtractInput,
  callJson,
  fieldLabel,
  isVaultOnlyField,
  joinLabels,
  renderExtraTemplate,
  type ChatLine,
  type Language,
} from "@govagent/shared";
import type { EngineDeps } from "../lib/ports.js";
import { errorMessage } from "./context.js";

/** Needed fields that aren't vault-only and have no saved value. */
export function missingFields(fields: readonly string[], profile: Record<string, string | undefined>): string[] {
  return fields.filter((f) => !isVaultOnlyField(f) && !profile[f]?.trim());
}

/** need_details with field names as everyday words (Appendix D: no field names). */
export function needDetailsText(fields: readonly string[], language: Language | null): string {
  return renderExtraTemplate("need_details", language, { fields: joinLabels(fields.map(fieldLabel), language) });
}

/**
 * Asks the extractor for values of `fields` the user typed in `chat` and saves
 * the valid ones. Returns the updated profile, or null if nothing was saved.
 * A failed call counts as nothing extracted.
 */
export async function saveDetailsFromChat(
  deps: EngineDeps,
  userId: string,
  chat: ChatLine[],
  fields: string[],
): Promise<Record<string, string> | null> {
  let values: Record<string, string>;
  try {
    const llm = await deps.llm();
    const res = await callJson(llm, {
      system: EXTRACT_SYSTEM_PROMPT,
      input: buildExtractInput(chat, fields),
      schema: ExtractOutputSchema,
    });
    values = acceptExtractedValues(res.data.values, fields);
  } catch (err) {
    deps.log.warn("extractor failed", { userId, message: errorMessage(err) });
    return null;
  }
  if (Object.keys(values).length === 0) return null;
  const user = await deps.store.patchProfile(userId, values, []);
  // Field names only: the values are the user's details.
  deps.log.info("saved details from chat", { userId, fields: Object.keys(values) });
  return user?.profile ?? null;
}
