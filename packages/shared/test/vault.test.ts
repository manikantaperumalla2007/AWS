// Section 7: names that refer to a vault-only ID, in any spelling.

import { describe, expect, it } from "vitest";
import { isVaultOnlyField, normalizeFieldName, vaultFieldFor } from "../src/vault.js";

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
    ["aadhar_card_no", "aadhaar"],
    ["adhar_card_no", "aadhaar"],
    ["aadhaarnumber", "aadhaar"],
    ["aadharno", "aadhaar"],
    ["aadhaar_uid", "aadhaar"],
    ["voter_id_card_no", "voter_id"],
    ["pan_card_no", "pan"],
    ["driving_licence_no", "driving_licence"],
    ["uid_card", "aadhaar"],
    ["Permanent Account Number", "pan"],
    ["epic_id", "voter_id"],
    ["electors photo identity card", "voter_id"],
    ["dl_card_number", "driving_licence"],
    ["licence_id", "driving_licence"],
    ["Driver License No.", "driving_licence"],
  ])("%s -> %s", (name, field) => {
    expect(vaultFieldFor(name)).toBe(field);
  });

  it.each(["full_name", "mobile", "company", "pancake", "panchayat", "address", "consumer_number"])(
    "%s is not vault-only",
    (name) => {
      expect(isVaultOnlyField(name)).toBe(false);
    },
  );

  it.each(["pancake", "panchayat", "company", "pincode", "panel_id", "pan_india_plan", "licence_plate", "epicentre", "dlf_phase"])(
    "%s stays ordinary",
    (name) => {
      expect(vaultFieldFor(name)).toBeNull();
    },
  );

  it("normalizes field names", () => {
    expect(normalizeFieldName("  Consumer Number ")).toBe("consumer_number");
    expect(normalizeFieldName("pin-code")).toBe("pin_code");
    expect(normalizeFieldName("Flat/House No.")).toBe("flat_house_no");
  });
});
