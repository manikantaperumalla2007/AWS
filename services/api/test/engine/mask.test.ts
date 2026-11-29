import { describe, expect, it } from "vitest";
import { maskDeep, profileMasker } from "../../src/engine/mask.js";

describe("profileMasker", () => {
  const mask = profileMasker({
    full_name: "Asha Verma",
    city: "Pune",
    address: "12 MG Road, Pune",
    pincode: "411001",
    short: "NA",
    aadhaar: "999988887777",
  });

  it("swaps saved values for placeholders, case-insensitively, longest first", () => {
    expect(mask("Name: ASHA VERMA, address 12 MG Road, Pune; city pune")).toBe(
      "Name: {{full_name}}, address {{address}}; city {{city}}",
    );
  });

  it("matches whole tokens only", () => {
    expect(mask("Punekar ref 4110015 and 411001.")).toBe("Punekar ref 4110015 and {{pincode}}.");
  });

  it("ignores very short values and vault-only fields", () => {
    expect(mask("NA 999988887777")).toBe("NA 999988887777");
  });

  it("is a no-op for an empty profile", () => {
    expect(profileMasker({})("Asha Verma")).toBe("Asha Verma");
  });

  it("maskDeep masks strings inside objects and arrays", () => {
    expect(maskDeep({ a: ["Asha Verma", 3], b: { c: "Pune" }, d: null }, mask)).toEqual({
      a: ["{{full_name}}", 3],
      b: { c: "{{city}}" },
      d: null,
    });
  });
});
