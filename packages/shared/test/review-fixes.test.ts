// Regression tests for issues found in the adversarial review (scratchpad/review/findings-*.jsonl).

import { describe, expect, it } from "vitest";
import { acceptExtractedValues } from "../src/extract.js";
import { extractPaymentDetails, isConsentAgreement, renderExtraTemplate } from "../src/extra-templates.js";
import { parseInstinctMessage } from "../src/parser.js";
import { asksForCode, looksLikeCodeReply, redactIds, redactUserText, verhoeffValid } from "../src/redact.js";
import { CreateUserBodySchema, UpdateProfileBodySchema } from "../src/schemas.js";
import { vaultFieldFor } from "../src/vault.js";

describe("redactIds (sec-8, spec-9)", () => {
  it("hides grouped Aadhaar and PAN always", () => {
    expect(redactIds("my aadhaar 2345 6789 0124 ok")).toBe("my aadhaar [ID hidden] ok");
    expect(redactIds("btw 2345-6789-0124")).toBe("btw [ID hidden]");
    expect(redactIds("PAN abcde1234f and ABCDE1234F")).toBe("PAN [ID hidden] and [ID hidden]");
  });

  it("hides a plain 12-digit Aadhaar only when Aadhaar is mentioned and the checksum is valid", () => {
    const valid = "234567890124";
    expect(verhoeffValid(valid)).toBe(true);
    expect(redactIds(`aadhar ${valid}`)).toBe("aadhar [ID hidden]");
    // A 12-digit consumer number with no Aadhaar mention stays visible to the planner.
    expect(redactIds(`consumer number ${valid}`)).toBe(`consumer number ${valid}`);
    expect(redactIds("aadhaar 234567890123")).toBe("aadhaar 234567890123"); // checksum fails
  });

  it("hides voter ID, licence and passport numbers only when the document is named", () => {
    expect(redactIds("voter id ABC1234567")).toBe("voter id [ID hidden]");
    expect(redactIds("complaint CMP1234567")).toBe("complaint CMP1234567");
    expect(redactIds("DL MH14 20110062821")).toBe("DL [ID hidden]");
    expect(redactIds("passport J8369854")).toBe("passport [ID hidden]");
  });

  it("leaves mobile numbers and ordinary text alone", () => {
    expect(redactIds("call 9876543210 about the bill of Rs 4500")).toBe("call 9876543210 about the bill of Rs 4500");
  });
});

describe("code redaction (sec-1, sec-7, conc-6)", () => {
  it("recognises short code replies", () => {
    for (const t of ["482913", "otp is 4829", "sorry, 482931", "A7kP2"]) expect(looksLikeCodeReply(t)).toBe(true);
    for (const t of ["yes please continue", "my bill is wrong and I want to complain about it today"]) {
      expect(looksLikeCodeReply(t)).toBe(false);
    }
  });

  it("hides codes only when asked to", () => {
    expect(redactUserText("sorry, 482931")).toBe("sorry, 482931");
    expect(redactUserText("sorry, 482931", { codes: true })).toBe("sorry, [code hidden]");
  });

  it("spots OTP / captcha requests outside NEED_INPUT[OTP]", () => {
    expect(asksForCode("Please provide the OTP sent to the registered mobile XXXXXX3210")).toBe("OTP");
    expect(asksForCode("I cannot read the captcha, what does it say?")).toBe("CAPTCHA");
    expect(asksForCode("I solved the captcha. Which district?")).toBeNull();
    expect(asksForCode("Which district should I pick?")).toBeNull();
  });
});

describe("vault field names (sec-9)", () => {
  it.each([
    ["aadhar_card_no", "aadhaar"],
    ["adhar_card_no", "aadhaar"],
    ["aadhaarnumber", "aadhaar"],
    ["aadharno", "aadhaar"],
    ["aadhaar_uid", "aadhaar"],
    ["voter_id_card_no", "voter_id"],
    ["pan_card_no", "pan"],
    ["driving_licence_no", "driving_licence"],
  ])("%s -> %s", (name, field) => {
    expect(vaultFieldFor(name)).toBe(field);
  });

  it.each(["pancake", "panchayat", "company", "pincode", "panel_id"])("%s stays ordinary", (name) => {
    expect(vaultFieldFor(name)).toBeNull();
  });
});

describe("ID-shaped values are refused (sec-9)", () => {
  it("rejects a grouped Aadhaar or a PAN under any field name", () => {
    expect(CreateUserBodySchema.safeParse({ profile: { notes: "2345 6789 0124" } }).success).toBe(false);
    expect(UpdateProfileBodySchema.safeParse({ profile: { ref: "ABCDE1234F" } }).success).toBe(false);
    expect(CreateUserBodySchema.safeParse({ profile: { consumer_number: "234567890124" } }).success).toBe(true);
  });

  it("drops ID-shaped values the extractor returns", () => {
    expect(acceptExtractedValues({ consumer_number: "2345 6789 0124", mobile: "9876543210" }, ["consumer_number", "mobile"])).toEqual({
      mobile: "9876543210",
    });
  });
});

describe("consent in Devanagari and emoji (spec-7)", () => {
  it.each(["हाँ", "हां ठीक है", "जी", "👍", "Haan bilkul"])("%s is agreement", (t) => {
    expect(isConsentAgreement(t)).toBe(true);
  });
  it.each(["नहीं", "हाँ नहीं", "मत करो", "👎", "not ok", "wait"])("%s is not agreement", (t) => {
    expect(isConsentAgreement(t)).toBe(false);
  });
});

describe("payment reference needs a digit (spec-17)", () => {
  it.each([
    ["Application submitted. Please pay Rs 50 at https://x.gov.in/pay", undefined],
    ["Order placed, pay Rs 20", undefined],
    ["Pay Rs 50. Reference: APP2026/123", "APP2026/123"],
  ])("%s", (text, ref) => {
    expect(extractPaymentDetails(text).ref).toBe(ref);
  });
});

describe("DONE with a long numeric reference (aws-2)", () => {
  it("keeps 16+ digit numbers exact, as strings", () => {
    const [e] = parseInstinctMessage('DONE: {"result":"ok","reference_id":20261129000123456789,"n":12}');
    if (e?.kind !== "DONE") throw new Error("expected DONE");
    expect(e.done).toEqual({ result: "ok", reference_id: "20261129000123456789", n: 12 });
  });
});

describe("final fallback templates (spec-2)", () => {
  it("renders in both languages", () => {
    expect(renderExtraTemplate("final_done", "en", { ref: "CMP-1" })).toContain("CMP-1");
    expect(renderExtraTemplate("final_done", "hinglish", { ref: "CMP-1" })).toContain("CMP-1");
    expect(renderExtraTemplate("final_failed", "hi")).toMatch(/dobara/);
  });
});
