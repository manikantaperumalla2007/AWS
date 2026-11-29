// Section 7: code (never the LLM) fills {{field}} placeholders right before a
// message goes to Instinct. Vault-only fields become "use the one saved in
// your vault"; their values are never looked up.

import { VAULT_PHRASE } from "./constants.js";
import { normalizeFieldName, vaultFieldFor } from "./vault.js";

const PLACEHOLDER = /\{\{\s*([A-Za-z][A-Za-z0-9_ .\-]*?)\s*\}\}/g;

export interface FillResult {
  /** Text with every resolvable placeholder filled. Unresolved ones are left as {{name}}. */
  text: string;
  /** Profile fields that were filled. */
  filled: string[];
  /** Vault-only fields replaced by the vault phrase. */
  vault: string[];
  /** Fields with no saved value. Do not send the text to Instinct while this is non-empty. */
  missing: string[];
}

export function fillPlaceholders(text: string, profile: Record<string, string | undefined>): FillResult {
  const filled = new Set<string>();
  const vault = new Set<string>();
  const missing = new Set<string>();
  const out = text.replace(PLACEHOLDER, (whole, rawName: string) => {
    const name = normalizeFieldName(rawName);
    const vaultField = vaultFieldFor(name);
    if (vaultField) {
      vault.add(vaultField);
      return VAULT_PHRASE;
    }
    const value = profile[name]?.trim();
    if (value) {
      filled.add(name);
      return value;
    }
    missing.add(name);
    return whole;
  });
  return { text: out, filled: [...filled], vault: [...vault], missing: [...missing] };
}

/** Names of all {{placeholders}} in a text (normalized). */
export function listPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => normalizeFieldName(m[1]!)))];
}

/**
 * Removes "{{" and "}}" from text that came from the LLM or the user, so it
 * can't smuggle a placeholder into a message where code fills them (e.g. a
 * complaint text containing "{{mobile}}").
 */
export function neutralizePlaceholders(text: string): string {
  // Repeat: one pass can create new pairs, e.g. "{}}{x}{{}" -> "{{x}}".
  let out = text;
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(/\{\{|\}\}/g, "");
  }
  return out;
}
