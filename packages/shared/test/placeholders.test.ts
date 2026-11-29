import { describe, expect, it } from "vitest";
import { VAULT_ONLY_FIELDS, VAULT_PHRASE } from "../src/constants.js";
import { fillPlaceholders, listPlaceholders, neutralizePlaceholders } from "../src/placeholders.js";
import { isVaultOnlyField, normalizeFieldName, vaultFieldFor } from "../src/vault.js";

const profile = { full_name: "Asha Verma", mobile: "9800000000", consumer_number: "1234567890", empty: "  " };

describe("fillPlaceholders", () => {
  it("fills profile fields", () => {
    const r = fillPlaceholders("Name {{full_name}}, mobile {{mobile}}", profile);
    expect(r).toEqual({
      text: "Name Asha Verma, mobile 9800000000",
      filled: ["full_name", "mobile"],
      vault: [],
      missing: [],
    });
  });

  it("tolerates spaces and case inside the braces", () => {
    expect(fillPlaceholders("{{ Full_Name }}", profile).text).toBe("Asha Verma");
  });

  it("replaces every vault-only field with the vault phrase and never reads a value for it", () => {
    for (const field of VAULT_ONLY_FIELDS) {
      const r = fillPlaceholders(`ID: {{${field}}}`, { [field]: "SHOULD-NOT-APPEAR" });
      expect(r.text).toBe(`ID: ${VAULT_PHRASE}`);
      expect(r.vault).toEqual([field]);
      expect(r.text).not.toContain("SHOULD-NOT-APPEAR");
    }
  });

  it("treats vault aliases (aadhar_number, PAN Card) as vault-only", () => {
    const r = fillPlaceholders("{{aadhar_number}} / {{PAN Card}}", { aadhar_number: "1111", pan_card: "X" });
    expect(r.text).toBe(`${VAULT_PHRASE} / ${VAULT_PHRASE}`);
    expect(r.vault.sort()).toEqual(["aadhaar", "pan"]);
  });

  it("reports missing and blank fields and leaves their placeholders in place", () => {
    const r = fillPlaceholders("{{address}} {{empty}} {{mobile}}", profile);
    expect(r.missing).toEqual(["address", "empty"]);
    expect(r.text).toBe("{{address}} {{empty}} 9800000000");
  });

  it("does not re-scan inserted values, and ignores $ patterns in values", () => {
    const r = fillPlaceholders("{{a}}|{{b}}", { a: "{{b}}", b: "$& $1" });
    expect(r.text).toBe("{{b}}|$& $1");
    expect(r.missing).toEqual([]);
  });

  it("leaves single braces and text without placeholders alone", () => {
    const text = 'DONE: {"result":"","reference_id":""}';
    expect(fillPlaceholders(text, profile).text).toBe(text);
  });
});

describe("listPlaceholders", () => {
  it("lists unique normalized names", () => {
    expect(listPlaceholders("{{mobile}} {{ Mobile }} {{pan}}")).toEqual(["mobile", "pan"]);
  });
});

describe("neutralizePlaceholders", () => {
  it("removes double braces", () => {
    expect(neutralizePlaceholders("call {{mobile}} now")).toBe("call mobile now");
  });

  it("cannot be tricked into leaving a placeholder by nesting", () => {
    for (const s of ["{}}{mobile}{{}", "{{{mobile}}}", "{{{{mobile}}}}", "}{{}{{mobile}}}{{}"]) {
      const out = neutralizePlaceholders(s);
      expect(out).not.toMatch(/\{\{|\}\}/);
      expect(fillPlaceholders(out, profile).filled).toEqual([]);
    }
  });
});

describe("vault-only field detection", () => {
  it.each([
    ["aadhaar", "aadhaar"],
    ["Aadhar No", "aadhaar"],
    ["aadhaar-number", "aadhaar"],
    ["UID", "aadhaar"],
    ["pan", "pan"],
    ["PAN_NUMBER", "pan"],
    ["passport_no", "passport"],
    ["voter id", "voter_id"],
    ["EPIC number", "voter_id"],
    ["driving license", "driving_licence"],
    ["DL", "driving_licence"],
  ])("%s -> %s", (name, field) => {
    expect(vaultFieldFor(name)).toBe(field);
  });

  it.each(["full_name", "mobile", "company", "pancake", "panchayat", "address", "consumer_number"])(
    "%s is not vault-only",
    (name) => {
      expect(isVaultOnlyField(name)).toBe(false);
    },
  );

  it("normalizes field names", () => {
    expect(normalizeFieldName("  Consumer Number ")).toBe("consumer_number");
    expect(normalizeFieldName("pin-code")).toBe("pin_code");
  });
});
