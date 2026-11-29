import { VAULT_ONLY_FIELDS, type VaultOnlyField } from "./constants.js";

/** Lowercase, trim, and turn spaces, dots and hyphens into underscores. */
export function normalizeFieldName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s.\-/]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

// Common spellings and variants people (or an LLM) use for vault-only IDs.
// Matching is on the normalized name, as a whole name or with a suffix such
// as _number / _no / _card / _id.
const ALIASES: Record<VaultOnlyField, readonly string[]> = {
  aadhaar: ["aadhaar", "aadhar", "adhaar", "adhar", "aadhaar_card", "uid", "uidai", "uid_number"],
  pan: ["pan", "pan_card", "pancard", "permanent_account_number"],
  passport: ["passport"],
  voter_id: ["voter_id", "voterid", "voter", "voter_card", "epic", "epic_number", "electors_photo_identity_card"],
  driving_licence: [
    "driving_licence",
    "driving_license",
    "drivers_license",
    "driver_license",
    "driving_licence_number",
    "dl",
    "dl_number",
    "licence",
    "license",
    "licence_number",
    "license_number",
  ],
};

const SUFFIXES = ["", "_number", "_no", "_num", "_card", "_id", "_card_number"];

const LOOKUP = new Map<string, VaultOnlyField>();
for (const field of VAULT_ONLY_FIELDS) {
  for (const alias of ALIASES[field]) {
    for (const suffix of SUFFIXES) LOOKUP.set(alias + suffix, field);
  }
}

/**
 * Returns the vault-only field a name refers to (e.g. "Aadhar No" -> "aadhaar"),
 * or null if it is an ordinary profile field.
 */
export function vaultFieldFor(name: string): VaultOnlyField | null {
  const normalized = normalizeFieldName(name);
  const exact = LOOKUP.get(normalized);
  if (exact) return exact;
  // Fallback on the name without separators, so "aadharno", "aadhar_card_no",
  // "voter_id_card_no" or "aadhaar_uid" can't slip through the list above.
  const compact = normalized.replace(/_/g, "");
  for (const [field, re] of COMPACT_PATTERNS) if (re.test(compact)) return field;
  return null;
}

// Tested against the separator-free name. PAN is anchored so "pancake" / "panchayat" stay ordinary.
const COMPACT_PATTERNS: ReadonlyArray<readonly [VaultOnlyField, RegExp]> = [
  ["aadhaar", /aadh?a+r|adhaa?r|uidai|^uid(no|num|number)?$/],
  ["pan", /^pan(card)?(no|num|number|id)?$|permanentaccountnumber/],
  ["passport", /passport/],
  ["voter_id", /voter|^epic(card)?(no|num|number)?$|electorsphoto/],
  ["driving_licence", /driv(ing|ers?)licen[cs]e|^dl(no|num|number)?$|^licen[cs]e(no|num|number)?$/],
];

export function isVaultOnlyField(name: string): boolean {
  return vaultFieldFor(name) !== null;
}
