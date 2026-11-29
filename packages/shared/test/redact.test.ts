// What a user types is cleaned before it reaches the LLM or the job log:
// vault-only ID numbers always, one-time codes around an OTP/captcha prompt.

import { describe, expect, it } from "vitest";
import { asksForCode, looksLikeCodeReply, redactIds, redactUserText, verhoeffValid } from "../src/redact.js";

describe("redactIds", () => {
  it("hides grouped Aadhaar and PAN always", () => {
    expect(redactIds("my aadhaar 2345 6789 0124 ok")).toBe("my aadhaar [ID hidden] ok");
    expect(redactIds("btw 2345-6789-0124")).toBe("btw [ID hidden]");
    expect(redactIds("PAN abcde1234f and ABCDE1234F")).toBe("PAN [ID hidden] and [ID hidden]");
  });

  it.each(["2345  6789  0124", "2345 - 6789 - 0124", "2345.6789.0124", "2345 6789 0124"])(
    "hides a grouped Aadhaar whatever separates the groups: %j",
    (id) => {
      expect(redactIds(`it is ${id} ok`)).toBe("it is [ID hidden] ok");
    },
  );

  it("leaves other groups of digits alone", () => {
    for (const text of ["readings 2345, then 6789, then 0124", "bill dated 2026-11-29 for Rs 4500.50", "2345 6789 units"]) {
      expect(redactIds(text)).toBe(text);
    }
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

describe("one-time codes typed in chat", () => {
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

  it("hides ID numbers whether or not codes are hidden", () => {
    expect(redactUserText("PAN ABCDE1234F, otp 482931")).toBe("PAN [ID hidden], otp 482931");
    expect(redactUserText("PAN ABCDE1234F, otp 482931", { codes: true })).toBe("PAN [ID hidden], otp [code hidden]");
  });
});

describe("asksForCode: OTP / captcha requests outside NEED_INPUT[OTP] and [CAPTCHA]", () => {
  it("spots a request for the OTP or for the captcha text", () => {
    expect(asksForCode("Please provide the OTP sent to the registered mobile XXXXXX3210")).toBe("OTP");
    expect(asksForCode("I cannot read the captcha, what does it say?")).toBe("CAPTCHA");
    expect(asksForCode("I solved the captcha. Which district?")).toBeNull();
    expect(asksForCode("Which district should I pick?")).toBeNull();
  });

  it("spots a captcha request typed with a curly apostrophe", () => {
    expect(asksForCode("I can’t make out the captcha")).toBe("CAPTCHA");
    expect(asksForCode("I couldn’t solve the captcha")).toBe("CAPTCHA");
  });
});
