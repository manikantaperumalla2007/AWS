// Public guest mode pieces in the shared package (docs/GUEST-MODE.md).

import { describe, expect, it } from "vitest";
import { GUEST_LIMITS } from "../src/constants.js";
import { EXTRA_TEMPLATE_KEYS, renderExtraTemplate } from "../src/extra-templates.js";
import { checkLeak } from "../src/leak-check.js";
import { ProcessEventSchema } from "../src/queue-messages.js";

describe("GUEST_LIMITS", () => {
  it("are the spec's daily limits per IP and for all guests", () => {
    expect(GUEST_LIMITS).toEqual({
      users: { perIp: 10, all: 300 },
      conversations: { perIp: 20, all: 500 },
      messages: { perIp: 40, all: 600 },
      jobs: { perIp: 3, all: 30 },
    });
  });
});

describe("guest templates", () => {
  it("are fixed templates, so the every-template leak check covers them", () => {
    expect(EXTRA_TEMPLATE_KEYS).toContain("guest_lookup_only");
    expect(EXTRA_TEMPLATE_KEYS).toContain("guest_limit");
  });

  it("say what the spec says, in English and Hinglish (also for hi)", () => {
    expect(renderExtraTemplate("guest_lookup_only", "en")).toBe(
      "In the public version I can't do this one: it needs an ID number like Aadhaar, a password login or a document upload. I can check a challan, file a complaint or check a status using your own details.",
    );
    expect(renderExtraTemplate("guest_lookup_only", "hinglish")).toBe(
      "Public version mein ye kaam nahi ho sakta: isme Aadhaar jaisa ID number, password login ya document upload chahiye. Main aapki apni details se challan check, complaint ya status check kar sakta hoon.",
    );
    expect(renderExtraTemplate("guest_limit", "en")).toBe("The public demo has reached today's limit. Please try again tomorrow.");
    expect(renderExtraTemplate("guest_limit", "hi")).toBe("Public demo ki aaj ki limit poori ho gayi hai. Kal phir try karna.");
  });

  it.each(["en", "hinglish"] as const)("pass the leak check (%s)", (language) => {
    for (const key of ["guest_lookup_only", "guest_limit", "guest_code_only", "guest_busy"] as const) {
      expect(checkLeak(renderExtraTemplate(key, language))).toEqual({ blocked: false, matches: [] });
    }
  });
});

describe("ProcessEventSchema.guestIp", () => {
  it("is optional, so owner events stay { conversationId, messageSk }", () => {
    expect(ProcessEventSchema.parse({ conversationId: "c", messageSk: "s" })).toEqual({ conversationId: "c", messageSk: "s" });
  });

  it("carries a guest's IP", () => {
    expect(ProcessEventSchema.parse({ conversationId: "c", messageSk: "s", guestIp: "2001:db8::1" }).guestIp).toBe("2001:db8::1");
  });

  it("refuses more than 64 characters or a non-string", () => {
    expect(ProcessEventSchema.safeParse({ conversationId: "c", messageSk: "s", guestIp: "1".repeat(65) }).success).toBe(false);
    expect(ProcessEventSchema.safeParse({ conversationId: "c", messageSk: "s", guestIp: 7 }).success).toBe(false);
  });
});
