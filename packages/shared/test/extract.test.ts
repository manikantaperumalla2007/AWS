// Details the user typed in chat, picked out by the extractor call and checked by code.

import { describe, expect, it } from "vitest";
import { ExtractOutputSchema, acceptExtractedValues, buildExtractInput } from "../src/extract.js";

describe("acceptExtractedValues", () => {
  it("keeps only the requested fields, trimmed, with numbers as text", () => {
    expect(
      acceptExtractedValues(
        { "Consumer Number": 123456, mobile: " 9876543210 ", city: "Pune", email: null, state: "  " },
        ["consumer_number", "mobile", "email", "state"],
      ),
    ).toEqual({ consumer_number: "123456", mobile: "9876543210" });
  });

  it("never keeps a vault-only field, even when it was asked for", () => {
    expect(
      acceptExtractedValues({ aadhaar: "999988887777", "PAN Card": "X", mobile: "98" }, ["aadhaar", "pan_card", "mobile"]),
    ).toEqual({ mobile: "98" });
  });

  it("drops ID-shaped values the extractor returns", () => {
    expect(acceptExtractedValues({ consumer_number: "2345 6789 0124", mobile: "9876543210" }, ["consumer_number", "mobile"])).toEqual({
      mobile: "9876543210",
    });
  });

  it("drops a value longer than a profile value may be", () => {
    expect(acceptExtractedValues({ address: "x".repeat(501), city: "Pune" }, ["address", "city"])).toEqual({ city: "Pune" });
  });
});

describe("extractor input and output", () => {
  it("sends the chat lines and the field names, nothing else", () => {
    const line = { role: "user" as const, text: "my number is 98", sk: "2026-11-29T10:00:00.000Z#X" };
    expect(JSON.parse(buildExtractInput([line], ["mobile"]))).toEqual({
      conversation: [{ role: "user", text: "my number is 98" }],
      fields: ["mobile"],
    });
  });

  it("accepts values as text, number or null, and a missing values object", () => {
    expect(ExtractOutputSchema.parse({ values: { mobile: "98", pincode: 411001, email: null } })).toEqual({
      values: { mobile: "98", pincode: 411001, email: null },
    });
    expect(ExtractOutputSchema.parse({})).toEqual({ values: {} });
    expect(ExtractOutputSchema.safeParse({ values: { mobile: ["98"] } }).success).toBe(false);
  });
});
