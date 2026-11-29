import { describe, expect, it } from "vitest";
import { extractLast4, nextStageToSend, renderUserTemplate, stageForEvent } from "../src/templates.js";

describe("renderUserTemplate", () => {
  it("fills last4 in English and Hinglish", () => {
    expect(renderUserTemplate("otp", "en", { last4: "4821" })).toBe(
      "The website just sent an OTP to your number ending 4821. Can you share it? It expires in a few minutes.",
    );
    expect(renderUserTemplate("otp", "hinglish", { last4: "4821" })).toBe(
      "Website ne aapke number 4821 pe OTP bheja hai. Bata doge? Kuch minute mein expire ho jayega.",
    );
  });

  it('drops "ending {last4}" when there is no last4', () => {
    expect(renderUserTemplate("otp", "en")).toBe(
      "The website just sent an OTP to your number. Can you share it? It expires in a few minutes.",
    );
    expect(renderUserTemplate("otp", "hinglish", { last4: " " })).toBe(
      "Website ne aapke number pe OTP bheja hai. Bata doge? Kuch minute mein expire ho jayega.",
    );
  });

  it('uses Hinglish for "hi" and English when the language is unknown', () => {
    expect(renderUserTemplate("holding", "hi")).toBe("Abhi kaam chal raha hai, thodi der mein batata hoon.");
    expect(renderUserTemplate("holding", null)).toBe("Still working on it, I'll update you shortly.");
  });

  it("fills consent and payment variables", () => {
    expect(renderUserTemplate("consent", "en", { text: "I declare the details are true" })).toBe(
      'Before submitting, the website asks you to agree to this: "I declare the details are true". Okay to go ahead?',
    );
    expect(renderUserTemplate("payment", "en", { amount: "50", link: "https://pay.gov.in/x", ref: "R1" })).toBe(
      "Everything's filled in. The last step is paying Rs 50; you can do that here: https://pay.gov.in/x. Reference: R1.",
    );
  });

  it("throws when a required variable is missing", () => {
    expect(() => renderUserTemplate("payment", "en", { amount: "50" })).toThrow(/\{link\}/);
  });
});

describe("extractLast4", () => {
  it.each([
    ["OTP sent to XXXXXX4821", "4821"],
    ["sent to ******4821.", "4821"],
    ["sent to +91-XXXXX-X4821 just now", "4821"],
    ["sent to xxxxxx4821", "4821"],
    ["sent to your number ending 4821", "4821"],
    ["sent to mobile ending with 4821", "4821"],
    ["sent to ●●●●●●4821", "4821"],
  ])("%s -> %s", (text, last4) => {
    expect(extractLast4(text)).toBe(last4);
  });

  it.each(["OTP sent to your registered mobile", "max file size 2048 KB", "sent to XXXXXXXX21", "Box 1234"])(
    "finds nothing in %j",
    (text) => {
      expect(extractLast4(text)).toBeUndefined();
    },
  );
});

describe("progress stages", () => {
  it.each([
    [{ kind: "NEED_INPUT", needType: "OTP" as const }, "logging_in"],
    [{ kind: "NEED_INPUT", needType: "CONFIRM_SUBMIT" as const }, "submitting"],
    [{ kind: "NEED_INPUT", needType: "CHOICE" as const }, null],
    [{ kind: "STATUS", text: "Trying to log in" }, "logging_in"],
    [{ kind: "STATUS", text: "Logging in with OTP" }, "logging_in"],
    [{ kind: "STATUS", text: "On the login page" }, "logging_in"],
    [{ kind: "STATUS", text: "Signing in" }, "logging_in"],
    [{ kind: "STATUS", text: "Logging into the portal" }, "logging_in"],
    [{ kind: "STATUS", text: "Trying to sign into the account" }, "logging_in"],
    [{ kind: "STATUS", text: "Added the item to the catalog in the list" }, null],
    [{ kind: "STATUS", text: "Filling the complaint form" }, "filling"],
    [{ kind: "STATUS", text: "Entered the consumer number" }, "filling"],
    [{ kind: "STATUS", text: "Submitting now" }, "submitting"],
    [{ kind: "STATUS", text: "Logged in, now filling the form" }, "filling"],
    [{ kind: "STATUS", text: "Opened the service center page" }, null],
    [{ kind: "STATUS", text: "Reading the information page" }, null],
    [{ kind: "IMPROVISED", text: "login popup closed" }, null],
  ])("%j -> %s", (event, stage) => {
    expect(stageForEvent(event)).toBe(stage);
  });

  it("sends each stage once and never goes backwards", () => {
    const login = { kind: "STATUS", text: "logging in" };
    const fill = { kind: "STATUS", text: "filling form" };
    expect(nextStageToSend(login, ["started"])).toBe("logging_in");
    expect(nextStageToSend(login, ["started", "logging_in"])).toBeNull();
    expect(nextStageToSend(login, ["started", "filling"])).toBeNull();
    expect(nextStageToSend(fill, ["started", "logging_in", "slow"])).toBe("filling");
  });
});
