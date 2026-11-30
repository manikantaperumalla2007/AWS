// Run from the repository root: npx vitest run web/src
import { describe, expect, it } from "vitest";
import { DICTS } from "./i18n";

// Sentences a guest or owner reads in the guest-mode flows: each must exist in
// all three languages, and Hindi / Hinglish must not silently fall back to English.
const SENTENCES = ["rate_limited", "guest_hint", "guest_unavailable", "key_rejected", "own_sub", "own_use", "use_public", "conn_public", "conn_owner", "connect_demo"] as const;
const LABELS = ["mode_public", "own_title"] as const;

describe("guest-mode strings", () => {
  for (const lang of ["en", "hi", "hinglish"] as const) {
    it(`has every guest-mode string in ${lang}`, () => {
      for (const k of [...SENTENCES, ...LABELS]) expect(DICTS[lang][k], `${lang}.${k}`).toMatch(/\S/);
    });
  }

  it("translates them for Hindi and Hinglish", () => {
    for (const k of SENTENCES) {
      expect(DICTS.hi[k], `hi.${k}`).not.toBe(DICTS.en[k]);
      expect(DICTS.hinglish[k], `hinglish.${k}`).not.toBe(DICTS.en[k]);
    }
    expect(DICTS.hi.mode_public).not.toBe(DICTS.en.mode_public);
  });

  it("says 'too many messages, try again later' in English", () => {
    expect(DICTS.en.rate_limited).toBe("Too many messages for now, please try again later.");
  });
});

describe("guest example prompts", () => {
  it("are tasks a visitor can do with their own details, including the two from the spec", () => {
    const items = DICTS.en.guest_categories.flatMap((c) => c.items);
    expect(items).toContain("What is the electricity complaint number in Hyderabad?");
    expect(items).toContain("How do I apply for a new ration card in Telangana?");
    expect(items).toContain("Check pending traffic challans on my vehicle");
    // Nothing that would need an ID number, a password login, an upload or a payment.
    for (const i of items) expect(i).not.toMatch(/\b(pay|payment|aadhaar|pan|password|login|log in|upload)\b/i);
  });

  it("exist in every language with the same services", () => {
    const ids = (l: keyof typeof DICTS) => DICTS[l].guest_categories.map((c) => `${c.id}:${c.items.length}`);
    expect(ids("hi")).toEqual(ids("en"));
    expect(ids("hinglish")).toEqual(ids("en"));
    expect(DICTS.hi.guest_categories[0]!.items[0]).not.toBe(DICTS.en.guest_categories[0]!.items[0]);
    expect(DICTS.hinglish.guest_categories[0]!.items[0]).not.toBe(DICTS.en.guest_categories[0]!.items[0]);
  });
});
