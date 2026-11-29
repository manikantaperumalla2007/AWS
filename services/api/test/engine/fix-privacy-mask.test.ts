// Review fixes spec-8, e2e-3, sec-4 (reformatted profile values slipped past the
// masker) and aws-2 (numbers DynamoDB can't store, or that echo a profile value).

import { afterEach, describe, expect, it } from "vitest";
import { maskDeep, profileMasker } from "../../src/engine/mask.js";
import { DONE_JSON, World, sup } from "./harness.js";

describe("profileMasker normalises what it matches", () => {
  const mask = profileMasker({
    full_name: "Asha Verma",
    mobile: "9876543210",
    consumer_number: "170012345678",
    address: "Flat 4B, Lotus Residency",
    email: "asha.verma@example.com",
    pincode: "411001",
  });

  it("mobile with a +91 / 91 / 0 prefix or grouped digits", () => {
    expect(mask("Mobile: +919876543210")).toBe("Mobile: {{mobile}}");
    expect(mask("Mobile:+91 98765 43210.")).toBe("Mobile:{{mobile}}.");
    expect(mask("ph 919876543210, alt 09876543210")).toBe("ph {{mobile}}, alt {{mobile}}");
    expect(mask("98765-43210 / 98765.43210")).toBe("{{mobile}} / {{mobile}}");
  });

  it("other numbers with spaces, dashes, dots or slashes between the digits", () => {
    expect(mask("Consumer: 1700 1234 5678; 1700-1234-5678; 1700/1234/5678")).toBe(
      "Consumer: {{consumer_number}}; {{consumer_number}}; {{consumer_number}}",
    );
    expect(mask("PIN 411 001")).toBe("PIN {{pincode}}");
  });

  it("still only whole numbers: no match inside a longer number", () => {
    expect(mask("19876543210 98765432101 4110015 2170012345678")).toBe("19876543210 98765432101 4110015 2170012345678");
  });

  it("text values with other spacing, punctuation, case or line breaks", () => {
    expect(mask("Name: ASHA  VERMA")).toBe("Name: {{full_name}}");
    expect(mask("Address: Flat 4B Lotus Residency")).toBe("Address: {{address}}");
    expect(mask("Address: flat 4b,\nLotus  Residency")).toBe("Address: {{address}}");
    expect(mask("mail asha.verma@example.com")).toBe("mail {{email}}");
    expect(mask("Ashaverma")).toBe("Ashaverma");
  });

  it("a mobile saved with its country code matches the bare number too", () => {
    const m = profileMasker({ mobile: "+91 90000 04821" });
    expect(m("Mobile: 9000004821 / 90000 04821 / +919000004821")).toBe("Mobile: {{mobile}} / {{mobile}} / {{mobile}}");
  });
});

describe("maskDeep and numbers", () => {
  const mask = profileMasker({ mobile: "9876543210", consumer_number: "170012345678" });

  it("numbers DynamoDB can't store become strings; ordinary numbers stay numbers", () => {
    expect(maskDeep({ a: 2 ** 60, b: Number.POSITIVE_INFINITY, c: Number.NaN, d: 10n, e: 42, f: 12.5 }, mask)).toEqual({
      a: String(2 ** 60),
      b: "Infinity",
      c: "NaN",
      d: "10",
      e: 42,
      f: 12.5,
    });
  });

  it("a number that is a profile value is masked like a string", () => {
    expect(maskDeep({ consumer: 170012345678, mobile: [9876543210] }, mask)).toEqual({
      consumer: "{{consumer_number}}",
      mobile: ["{{mobile}}"],
    });
  });
});

describe("reformatted echoes never reach the LLM or the job log (engine)", () => {
  let w: World;
  afterEach(async () => {
    await w.assertPrivacy();
  });

  it("CONFIRM_SUBMIT with +91 mobile, grouped consumer number, double-spaced name, split address", async () => {
    w = await World.create();
    const jobId = await w.startJob();
    w.llm.reply(sup("reply_to_agent", { to_agent: "confirm" }));
    await w.instinctSays(
      "NEED_INPUT[CONFIRM_SUBMIT]: Name: ASHA  VERMA; Mobile: +919876543210; Consumer: 1700 1234 5678; Address: Flat 4B,\nLotus Residency",
    );
    const latest = w.llm.input(-1)["latest_event"] as { text: string };
    expect(latest.text).toBe(
      "NEED_INPUT[CONFIRM_SUBMIT]: Name: {{full_name}}; Mobile: {{mobile}}; Consumer: {{consumer_number}}; Address: {{address}}",
    );
    const seen = w.llm.allText() + JSON.stringify(await w.events(jobId));
    for (const raw of ["ASHA  VERMA", "919876543210", "1700 1234 5678", "Lotus Residency"]) expect(seen).not.toContain(raw);
  });

  it("DONE JSON echoing the consumer number as a number is masked in the logged meta", async () => {
    w = await World.create();
    const jobId = await w.startJob();
    await w.instinctSays("", "jobs/J1/a.png");
    await w.instinctSays("", "jobs/J1/b.png");
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Filed. Complaint number CMP-2026-7781." }));
    await w.instinctSays(`DONE: ${DONE_JSON.replace('"notes":""', '"notes":"","consumer":170012345678')}`);
    expect((await w.event(jobId, "DONE")).meta["done"]).toMatchObject({ consumer: "{{consumer_number}}" });
  });
});
