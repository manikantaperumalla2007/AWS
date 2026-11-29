import { describe, expect, it } from "vitest";
import { FAILURE_CODES } from "../src/constants.js";
import { checkLeak } from "../src/leak-check.js";

describe("checkLeak: blocks internals", () => {
  it.each([
    ["Your number is {{mobile}}", "{ or }"],
    ['Result: {"reference_id":"X"}', "{ or }"],
    ["closing } only", "{ or }"],
    ["NEED_INPUT[OTP]: share it", "NEED_INPUT"],
    ["need_input otp", "NEED_INPUT"],
    ["STATUS: logged in", "STATUS:"],
    ["DONE: filed", "DONE:"],
    ["The job FAILED", "FAILED"],
    ["IMPROVISED: used search", "IMPROVISED:"],
    ["PAYMENT_READY now", "PAYMENT_READY"],
    ["Instinct is working on it", "Instinct"],
    ["the instinct agent", "Instinct"],
    ["The router decided", "router"],
    ["Here is the JSON", "JSON"],
    ["parsed json output", "JSON"],
  ])("blocks %j", (text, label) => {
    const r = checkLeak(text);
    expect(r.blocked).toBe(true);
    expect(r.matches).toContain(label);
  });

  it.each(FAILURE_CODES.map((c) => [c]))("blocks the failure code %s", (code) => {
    expect(checkLeak(`It stopped with ${code} on the site`).matches).toContain(code);
  });

  it("reports every rule that matched", () => {
    expect(checkLeak("FAILED: SITE_DOWN from Instinct").matches).toEqual(
      expect.arrayContaining(["FAILED", "SITE_DOWN", "Instinct"]),
    );
  });
});

describe("checkLeak: allows normal text", () => {
  it.each([
    "I've filed your complaint. Your complaint number is CMP123456, status: registered.",
    "Status: registered. I'll check again tomorrow.",
    "The payment failed on the website, so nothing was charged.",
    "The website's slow today, still working on it.",
    "I need the OTP sent to your number ending 4821 to log in.",
    "Aapki complaint darj ho gayi hai. Complaint number CMP123 hai.",
    "It was done: your request is in.",
    "Your area is unknown to the electricity office; which district are you in?",
    "Your internet routers and switches are not covered by this office.",
    "Screenshots attached for your records.",
  ])("allows %j", (text) => {
    expect(checkLeak(text)).toEqual({ blocked: false, matches: [] });
  });
});
