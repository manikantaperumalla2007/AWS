// Fixed messages beyond Appendix E, the consent keyword check (Section 5.5)
// and the details pulled out of a payment message.

import { describe, expect, it } from "vitest";
import {
  extractPaymentDetails,
  fieldLabel,
  isConsentAgreement,
  joinLabels,
  renderExtraTemplate,
} from "../src/extra-templates.js";

describe("renderExtraTemplate", () => {
  it("renders the final fallback messages in both languages", () => {
    expect(renderExtraTemplate("final_done", "en", { ref: "CMP-1" })).toContain("CMP-1");
    expect(renderExtraTemplate("final_done", "hinglish", { ref: "CMP-1" })).toContain("CMP-1");
    expect(renderExtraTemplate("final_failed", "hi")).toMatch(/dobara/);
  });

  it("uses English when the language is not known yet", () => {
    expect(renderExtraTemplate("queued", null)).toBe("Got it. I'm finishing another request first, then I'll start on yours.");
  });

  it("throws when a value the message needs is missing", () => {
    expect(() => renderExtraTemplate("need_details", "en")).toThrow(/\{fields\}/);
    expect(() => renderExtraTemplate("final_done", "en", { ref: " " })).toThrow(/\{ref\}/);
  });
});

describe("field names as everyday words", () => {
  it("turns a field name into a label and joins labels in the user's language", () => {
    const labels = ["consumer_number", "full_name", "mobile"].map(fieldLabel);
    expect(labels).toEqual(["consumer number", "full name", "mobile"]);
    expect(joinLabels(labels, "en")).toBe("consumer number, full name and mobile");
    expect(joinLabels(labels, "hinglish")).toBe("consumer number, full name aur mobile");
    expect(joinLabels(["mobile"], "en")).toBe("mobile");
    expect(renderExtraTemplate("need_details", "en", { fields: joinLabels(labels.slice(0, 2), "en") })).toBe(
      "To do this I need a few details: consumer number and full name. Can you send them?",
    );
  });
});

describe("isConsentAgreement", () => {
  it.each(["हाँ", "हां ठीक है", "जी", "👍", "Haan bilkul"])("%s is agreement", (t) => {
    expect(isConsentAgreement(t)).toBe(true);
  });

  it.each(["नहीं", "हाँ नहीं", "मत करो", "👎", "not ok", "wait"])("%s is not agreement", (t) => {
    expect(isConsentAgreement(t)).toBe(false);
  });

  it.each(["yes", "Yes.", "ok", "OK 👍", "haan ji", "go ahead", "I agree", "I accept", "theek hai, kar do", "y", "Y!"])(
    "%s is agreement",
    (t) => {
      expect(isConsentAgreement(t)).toBe(true);
    },
  );

  it.each([
    "I don't agree",
    "I don’t agree", // curly apostrophe, as phone keyboards type it
    "I dont agree",
    "I can’t agree to this",
    "I cannot agree",
    "won't proceed",
    "this isn’t ok",
    "theek nhi hai",
    "no thanks, I do not accept",
  ])("a refusal in any spelling is not agreement: %s", (t) => {
    expect(isConsentAgreement(t)).toBe(false);
  });

  it.each(["ok wait", "ok, hold on", "yes but later", "baad mein kar do", "haan, ruk jao", "ठीक है, रुकिए"])(
    '"not yet" is not agreement: %s',
    (t) => {
      expect(isConsentAgreement(t)).toBe(false);
    },
  );

  it.each(["is it ok?", "should I agree?", "are you sure?", "ok?", "ठीक है?", "y?", "y should I", "why should I continue"])(
    "a question is not agreement: %s",
    (t) => {
      expect(isConsentAgreement(t)).toBe(false);
    },
  );

  it("a yes next to a separate question is still agreement", () => {
    expect(isConsentAgreement("haan, kar do. kitna time lagega?")).toBe(true);
    expect(isConsentAgreement("is it safe? yes, go ahead")).toBe(true);
  });
});

describe("extractPaymentDetails", () => {
  it("reads the amount, the link and the reference", () => {
    expect(extractPaymentDetails("Fee of Rs 250 due at https://pay.example.gov.in/x?id=9 Reference: APP12345")).toEqual({
      amount: "250",
      link: "https://pay.example.gov.in/x?id=9",
      ref: "APP12345",
    });
    expect(extractPaymentDetails("payment page reached")).toEqual({});
  });

  it.each([
    ["Rs.1,200.50/- only", "1,200.50"],
    ["₹ 1,00,000 is due", "1,00,000"],
    ["Amount: INR 500.", "500"],
    ["Pay Rs 50, then come back", "50"],
    ["The page expires in 24 hours 30 minutes; pay Rs 50", "50"],
    ["Valid for 2 years 2027 from today", undefined],
    ["Rs, to be confirmed", undefined],
  ])("amount in %j", (text, amount) => {
    expect(extractPaymentDetails(text).amount).toBe(amount);
  });

  it.each([
    ["Pay at https://pay.gov.in/a.", "https://pay.gov.in/a"],
    ["Pay here: *https://pay.gov.in/a*", "https://pay.gov.in/a"],
    ["(link: https://pay.gov.in/a?x=1&y=2), thanks", "https://pay.gov.in/a?x=1&y=2"],
  ])("link in %j", (text, link) => {
    expect(extractPaymentDetails(text).link).toBe(link);
  });

  // The reference must contain a digit, so "Application submitted" doesn't yield "submitted".
  it.each([
    ["Application submitted. Please pay Rs 50 at https://x.gov.in/pay", undefined],
    ["Order placed, pay Rs 20", undefined],
    ["Pay Rs 50. Reference: APP2026/123", "APP2026/123"],
    ["payment page reached, application no: APP777001", "APP777001"],
    ["Transaction ID: TXN-778899", "TXN-778899"],
  ])("reference in %j", (text, ref) => {
    expect(extractPaymentDetails(text).ref).toBe(ref);
  });
});
