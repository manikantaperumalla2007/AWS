import { describe, expect, it } from "vitest";
import { buildPlanningInput, buildSupervisorInput, isCodeOnlyEvent, profileFieldNames } from "../src/router-input.js";
import { PlanningOutputSchema } from "../src/schemas.js";

const profile = {
  full_name: "Asha Verma",
  mobile: "9800000000",
  address: "12 MG Road",
  blank: " ",
  aadhaar: "999988887777",
};
const VALUES = ["Asha Verma", "9800000000", "12 MG Road", "999988887777"];

const site = {
  siteId: "elec_x",
  authority: "Provider Y",
  region: { state: "State X", districts: ["A"] },
  task_types: ["COMPLAINT" as const],
  start_url: "https://example.gov.in",
  steps: ["Open"],
  required_fields: ["full_name", "mobile"],
  upload_limits: "",
  notes: "OTP to mobile",
  worksFromInstinct: false,
};

const plan = PlanningOutputSchema.parse({
  status: "ready",
  language: "en",
  task_type: "COMPLAINT",
  goal: "g",
  authority: "a",
  flow: ["FILL"],
  expected_output: "e",
});

describe("profileFieldNames", () => {
  it("returns sorted names of non-empty, non-vault fields only", () => {
    expect(profileFieldNames(profile)).toEqual(["address", "full_name", "mobile"]);
  });
});

describe("buildPlanningInput", () => {
  it("never contains profile values, only names", () => {
    const input = buildPlanningInput({ conversation: [{ role: "user", text: "my bill is wrong" }], sites: [site], profile });
    for (const v of VALUES) expect(input).not.toContain(v);
    const parsed = JSON.parse(input);
    expect(parsed.profile_fields).toEqual(["address", "full_name", "mobile"]);
    expect(parsed.vault_only_fields).toEqual(["aadhaar", "pan", "passport", "voter_id", "driving_licence"]);
    expect(parsed.registry[0]).toMatchObject({ id: "elec_x", required_fields: ["full_name", "mobile"] });
    expect(parsed.conversation).toEqual([{ role: "user", text: "my bill is wrong" }]);
  });

  it("adds user_language to the planning input when given", () => {
    const input = JSON.parse(buildPlanningInput({ conversation: [], sites: [], profile: {}, languageHint: "en" }));
    expect(input.user_language).toBe("en");
    expect(JSON.parse(buildPlanningInput({ conversation: [], sites: [], profile: {} }))).not.toHaveProperty("user_language");
  });
});

describe("buildSupervisorInput", () => {
  const base = {
    plan,
    language: "en" as const,
    chat: Array.from({ length: 14 }, (_, i) => ({ role: "user" as const, text: `m${i}` })),
    profile,
    counters: { routerExchanges: 2, helpCount: 0, retryCount: 0 },
    screenshotsCount: 1,
  };

  it("keeps the last 10 chat lines, truncates event text and hides values", () => {
    const input = buildSupervisorInput({
      ...base,
      jobEvents: [{ from: "instinct", kind: "STATUS", text: "x".repeat(800) }],
      latestEvent: { from: "instinct", kind: "NEED_INPUT", text: "Pick one", meta: { needType: "CHOICE" } },
    });
    for (const v of VALUES) expect(input).not.toContain(v);
    const parsed = JSON.parse(input);
    expect(parsed.chat_last_10.map((m: { text: string }) => m.text)).toEqual(
      Array.from({ length: 10 }, (_, i) => `m${i + 4}`),
    );
    expect(parsed.job_events[0].text).toHaveLength(500);
    expect(parsed.latest_event).toMatchObject({ kind: "NEED_INPUT", text: "Pick one" });
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "chat_last_10",
        "counters",
        "job_events",
        "language",
        "latest_event",
        "plan",
        "profile_fields",
        "screenshots_count",
        "vault_only_fields",
      ].sort(),
    );
  });

  it("redacts OTP / CAPTCHA / CONSENT / PAYMENT events and sensitive user replies in the history", () => {
    const input = buildSupervisorInput({
      ...base,
      jobEvents: [
        { from: "instinct", kind: "NEED_INPUT", text: "OTP sent to XXXXXX4821", meta: { needType: "OTP" } },
        { from: "user", kind: "USER_REPLY", text: "OTP: 482913", meta: { sensitive: true } },
        { from: "instinct", kind: "PAYMENT_READY", text: "Pay Rs 50" },
      ],
      latestEvent: { from: "instinct", kind: "UNTAGGED", text: "hello" },
    });
    expect(input).not.toContain("482913");
    expect(input).not.toContain("XXXXXX4821");
    expect(input).not.toContain("Pay Rs 50");
  });

  it.each([
    [{ from: "instinct" as const, kind: "NEED_INPUT", text: "otp", meta: { needType: "OTP" } }],
    [{ from: "instinct" as const, kind: "NEED_INPUT", text: "captcha", meta: { needType: "CAPTCHA" } }],
    [{ from: "instinct" as const, kind: "NEED_INPUT", text: "agree?", meta: { needType: "CONSENT" } }],
    [{ from: "instinct" as const, kind: "NEED_INPUT", text: "pay", meta: { needType: "PAYMENT" } }],
    [{ from: "instinct" as const, kind: "PAYMENT_READY", text: "pay" }],
  ])("refuses to send a code-only latest event: %j", (latestEvent) => {
    expect(isCodeOnlyEvent(latestEvent)).toBe(true);
    expect(() => buildSupervisorInput({ ...base, jobEvents: [], latestEvent })).toThrow(/code-only/);
  });
});
