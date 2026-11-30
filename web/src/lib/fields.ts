// Profile fields, the client-side ID guard and small text helpers. The backend
// enforces the same ID rules (packages/shared/src/vault.ts); checking here just
// tells the user before they press Save.

export const STATES = [
  "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa", "Gujarat", "Haryana",
  "Himachal Pradesh", "Jharkhand", "Karnataka", "Kerala", "Madhya Pradesh", "Maharashtra", "Manipur",
  "Meghalaya", "Mizoram", "Nagaland", "Odisha", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana",
  "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal", "Andaman and Nicobar Islands", "Chandigarh",
  "Dadra and Nagar Haveli and Daman and Diu", "Delhi", "Jammu and Kashmir", "Ladakh", "Lakshadweep", "Puducherry",
];

/** Fields with their own input in the forms; anything else is an "other number". */
export const CORE_FIELDS = ["full_name", "mobile", "email", "state", "district", "city", "pincode", "address", "consumer_number"] as const;

export const FIELD_LABELS: Record<string, { en: string; hi: string }> = {
  full_name: { en: "Name", hi: "नाम" },
  mobile: { en: "Mobile", hi: "मोबाइल" },
  email: { en: "Email", hi: "ईमेल" },
  state: { en: "State", hi: "राज्य" },
  district: { en: "District", hi: "ज़िला" },
  city: { en: "City", hi: "शहर" },
  pincode: { en: "PIN code", hi: "पिन कोड" },
  address: { en: "Address", hi: "पता" },
  consumer_number: { en: "Electricity consumer no.", hi: "बिजली कंज़्यूमर नंबर" },
};

export function fieldLabel(name: string, lang: "en" | "hi"): string {
  const known = FIELD_LABELS[name];
  if (known) return known[lang];
  const words = name.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "Water connection no." -> "water_connection_no", the backend's field-name rule. */
export function toFieldName(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^(\d)/, "n_$1")
    .slice(0, 64);
}

const ID_NAMES: [RegExp, string][] = [
  [/aadh?aa?r|(^|_)uid(_|$)/i, "Aadhaar"],
  [/(^|_)pan(_|$)|pan ?card|permanent account/i, "PAN"],
  [/passport/i, "Passport"],
  [/voter|epic/i, "Voter ID"],
  [/licen[cs]e|(^|_)dl(_|$)/i, "Driving licence"],
];

/** Name of the ID document a field name refers to, if any. */
export function idFieldKind(name: string): string | null {
  for (const [re, what] of ID_NAMES) if (re.test(name)) return what;
  return null;
}

/** Grouped Aadhaar ("1234 5678 9012") or a PAN ("ABCDE1234F"). */
export function looksLikeIdValue(value: string): boolean {
  const v = value.trim();
  return /^\d{4}[\s-]\d{4}[\s-]\d{4}$/.test(v) || /^[A-Z]{5}\d{4}[A-Z]$/i.test(v);
}

export function cleanProfile(p: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) if (v.trim()) out[k] = v.trim();
  return out;
}

export function firstName(profile: Record<string, string>): string {
  return (profile.full_name ?? "").trim().split(/\s+/)[0] ?? "";
}
