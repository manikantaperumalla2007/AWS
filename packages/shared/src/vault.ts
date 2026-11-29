import type { VaultOnlyField } from "./constants.js";

/** Lowercase, trim, and turn spaces, dots, hyphens and slashes into underscores. */
export function normalizeFieldName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s.\-/]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

// Spellings and variants people (or an LLM) use for vault-only IDs, tested
// against the normalized name without underscores ("Aadhar Card No" ->
// "aadharcardno"). The short names (uid, pan, epic, dl, licence) must be the
// whole name apart from suffixes like card / no / number / id, so "pancake",
// "panchayat" and "licence_plate" stay ordinary fields.
const SUFFIX = "(?:card|no|num|number|id)*";
const PATTERNS: ReadonlyArray<readonly [VaultOnlyField, RegExp]> = [
  ["aadhaar", new RegExp(`aadh?a+r|adhaa?r|uidai|^uid${SUFFIX}$`)],
  ["pan", new RegExp(`^pan${SUFFIX}$|permanentaccountnumber`)],
  ["passport", /passport/],
  ["voter_id", new RegExp(`voter|^epic${SUFFIX}$|electorsphoto`)],
  ["driving_licence", new RegExp(`driv(?:ing|ers?)licen[cs]e|^dl${SUFFIX}$|^licen[cs]e${SUFFIX}$`)],
];

/**
 * Returns the vault-only field a name refers to (e.g. "Aadhar No" -> "aadhaar"),
 * or null if it is an ordinary profile field.
 */
export function vaultFieldFor(name: string): VaultOnlyField | null {
  const compact = normalizeFieldName(name).replace(/_/g, "");
  for (const [field, re] of PATTERNS) if (re.test(compact)) return field;
  return null;
}

export function isVaultOnlyField(name: string): boolean {
  return vaultFieldFor(name) !== null;
}
