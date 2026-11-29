// Code-side language detection for the planner's "language" field. Light
// models label plain English as Hinglish; the user's own words are a better
// guide. Used as a hint in the planning input and to correct the plan's
// language before fixed templates pick their wording.

import type { Language } from "./constants.js";

const DEVANAGARI = /[ऀ-ॿ]/;

// Common Hindi words written in Latin script. Whole words, case-insensitive.
// Words that are also ordinary English are left out on purpose, because one
// stray hit must not turn English into Hinglish: "the" (Hindi "were"), "to",
// "do", "me", "main", "mere" ("a mere Rs 50"), "hum" ("the meter's hum"),
// "par" ("on par with"), "ya" (chat spelling of "yeah"), "paise" / "paisa"
// ("50 paise per unit" on every tariff notice).
const HINGLISH_WORDS = new Set([
  "hai", "hain", "ho", "hoon", "hu", "tha", "thi", "kya", "kaise", "kyun", "kyon", "kab", "kahan", "mera",
  "meri", "mujhe", "humara", "humare", "hamara", "hamare", "aap", "aapka", "aapki", "aapke", "tum", "tumhara",
  "nahi", "nahin", "nhi", "bhi", "aur", "ka", "ki", "ke", "ko", "se", "mein", "mai", "pe", "kar", "karo",
  "karna", "karne", "karni", "karta", "karti", "karte", "kardo", "chahiye", "bata", "batao", "bataiye",
  "dijiye", "kijiye", "bijli", "galat", "zyada", "jyada", "bahut", "abhi", "accha", "acha", "theek", "thik",
  "haan", "ji", "yeh", "ye", "woh", "wo", "isko", "usko", "kuch", "sab", "wala", "wali", "raha", "rahi",
  "rahe", "gaya", "gayi", "gaye", "ek", "kaam", "liye", "phir", "lekin", "agar", "toh", "hoga", "hogi", "hua",
  "hui", "chahta", "chahti", "dena", "dedo", "karwa", "karwana", "bhai", "yaar", "kitna", "kitne", "sirf",
  "jaldi", "aaj", "kripya", "dhanyavaad", "shukriya", "madad", "kaun", "kaunsa", "kyunki", "matlab", "samajh",
]);

/**
 * "hi" if any Devanagari; "hinglish" if two of the Hindi words above appear
 * (one is enough in a text of up to four words); else "en". All the given
 * texts count equally: pass only the user's own recent lines.
 */
export function detectLanguage(userTexts: string[]): Language {
  const text = userTexts.join(" ");
  if (DEVANAGARI.test(text)) return "hi";
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.length === 0) return "en";
  const hits = words.filter((w) => HINGLISH_WORDS.has(w)).length;
  if (hits >= 2 || (words.length <= 4 && hits >= 1)) return "hinglish";
  return "en";
}
