import { describe, expect, it } from "vitest";
import {
  CreateConversationBodySchema,
  CreateUserBodySchema,
  DoneResultSchema,
  PlanningOutputSchema,
  PostMessageBodySchema,
  SiteEntrySchema,
  SupervisorOutputSchema,
  UpdateProfileBodySchema,
} from "../src/schemas.js";

const readyPlan = {
  status: "ready",
  message_to_user: "",
  language: "en",
  task_type: "COMPLAINT",
  goal: "Register a complaint about a wrong electricity bill",
  authority: "Provider Y",
  region: { state: "State X", district: "A", city: "" },
  site_id: "elec_complaint_stateX_providerY",
  start_url: "https://example.gov.in/complaint",
  flow: ["LOGIN_OTP", "NAVIGATE", "FILL", "SUBMIT", "RETRIEVE"],
  steps: ["Open 'Consumer Services'"],
  fields_needed: ["full_name", "mobile", "consumer_number"],
  missing_fields: [],
  free_text: { complaint: "Bill too high" },
  expected_output: "complaint number and status",
};

describe("PlanningOutputSchema", () => {
  it("accepts a complete ready plan", () => {
    expect(PlanningOutputSchema.parse(readyPlan)).toMatchObject({ status: "ready", site_id: readyPlan.site_id });
  });

  it("normalizes casing, nulls and empty strings", () => {
    const p = PlanningOutputSchema.parse({
      ...readyPlan,
      status: "Ready",
      language: "Hinglish",
      task_type: "complaint",
      flow: ["login_otp", " fill "],
      site_id: "",
      start_url: null,
      region: null,
      steps: null,
      fields_needed: ["Full Name", "mobile", "mobile"],
      free_text: null,
    });
    expect(p).toMatchObject({
      status: "ready",
      language: "hinglish",
      task_type: "COMPLAINT",
      flow: ["LOGIN_OTP", "FILL"],
      site_id: null,
      start_url: null,
      region: { state: "", district: "", city: "" },
      steps: [],
      fields_needed: ["full_name", "mobile"],
      free_text: {},
    });
  });

  it("accepts free_text given as a plain string", () => {
    expect(PlanningOutputSchema.parse({ ...readyPlan, free_text: "Bill too high" }).free_text).toEqual({
      text: "Bill too high",
    });
  });

  it("rejects a ready plan with no flow, goal or authority", () => {
    const r = PlanningOutputSchema.safeParse({ ...readyPlan, flow: [], goal: "", authority: null });
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => i.path[0]).sort()).toEqual(["authority", "flow", "goal"]);
  });

  it("rejects a step not in the allowed list", () => {
    expect(PlanningOutputSchema.safeParse({ ...readyPlan, flow: ["CLICK"] }).success).toBe(false);
  });

  it("rejects a non-URL start_url on a ready plan", () => {
    expect(PlanningOutputSchema.safeParse({ ...readyPlan, start_url: "example.gov.in" }).success).toBe(false);
  });

  it("accepts a clarify answer with only a question", () => {
    const p = PlanningOutputSchema.parse({
      status: "clarify",
      message_to_user: "Which state are you in?",
      language: "en",
    });
    expect(p).toMatchObject({ status: "clarify", flow: [], task_type: "", free_text: {} });
  });

  it("rejects clarify or out_of_scope without a message", () => {
    expect(PlanningOutputSchema.safeParse({ status: "clarify", message_to_user: "", language: "en" }).success).toBe(
      false,
    );
  });

  it("rejects an unknown status or language", () => {
    expect(PlanningOutputSchema.safeParse({ ...readyPlan, status: "done" }).success).toBe(false);
    expect(PlanningOutputSchema.safeParse({ ...readyPlan, language: "ta" }).success).toBe(false);
  });
});

describe("SupervisorOutputSchema", () => {
  it("accepts each action with what it needs", () => {
    expect(SupervisorOutputSchema.parse({ action: "reply_to_agent", to_agent: "confirm" }).to_user).toBe("");
    expect(SupervisorOutputSchema.parse({ action: "ask_user", to_user: "Which one?" }).verified).toBe(false);
    expect(SupervisorOutputSchema.parse({ action: "none", reason: "update" }).action).toBe("none");
    expect(SupervisorOutputSchema.parse({ action: "FINAL_TO_USER", to_user: "Done", verified: true }).action).toBe(
      "final_to_user",
    );
  });

  it("rejects actions missing their message", () => {
    expect(SupervisorOutputSchema.safeParse({ action: "reply_to_agent" }).success).toBe(false);
    expect(SupervisorOutputSchema.safeParse({ action: "ask_user", to_user: " " }).success).toBe(false);
    expect(SupervisorOutputSchema.safeParse({ action: "abort", to_agent: "stop" }).success).toBe(false);
  });

  it("rejects an unknown action", () => {
    expect(SupervisorOutputSchema.safeParse({ action: "pay", to_user: "x" }).success).toBe(false);
  });
});

describe("DoneResultSchema", () => {
  it("coerces numbers, fills missing fields and keeps extra keys", () => {
    expect(DoneResultSchema.parse({ result: "ok", reference_id: 12345, extra: true })).toEqual({
      result: "ok",
      reference_id: "12345",
      page_url: "",
      screenshots: [],
      notes: "",
      extra: true,
    });
  });
});

describe("API body schemas", () => {
  it("normalizes profile field names and drops empty values", () => {
    const b = CreateUserBodySchema.parse({ profile: { "Full Name": " Asha ", mobile: "98", city: "" } });
    expect(b.profile).toEqual({ full_name: "Asha", mobile: "98" });
  });

  it("defaults to an empty profile", () => {
    expect(CreateUserBodySchema.parse({}).profile).toEqual({});
  });

  it.each(["aadhaar", "Aadhar Number", "pan", "passport", "voter_id", "driving_licence", "DL"])(
    "rejects the vault-only field %s",
    (field) => {
      const r = CreateUserBodySchema.safeParse({ profile: { [field]: "x" } });
      expect(r.success).toBe(false);
      expect(r.error!.issues[0]!.message).toMatch(/never stored/);
    },
  );

  it("rejects invalid field names and over-long values", () => {
    expect(CreateUserBodySchema.safeParse({ profile: { "9lives": "x" } }).success).toBe(false);
    expect(CreateUserBodySchema.safeParse({ profile: { note: "x".repeat(501) } }).success).toBe(false);
  });

  it("rejects a grouped Aadhaar or a PAN as a value, under any field name", () => {
    expect(CreateUserBodySchema.safeParse({ profile: { notes: "2345 6789 0124" } }).success).toBe(false);
    expect(UpdateProfileBodySchema.safeParse({ profile: { ref: "ABCDE1234F" } }).success).toBe(false);
    expect(CreateUserBodySchema.safeParse({ profile: { consumer_number: "234567890124" } }).success).toBe(true);
  });

  it("splits a profile patch into fields to set and to remove", () => {
    const b = UpdateProfileBodySchema.parse({ profile: { City: "Pune", pincode: null, email: "" } });
    expect(b.profile).toEqual({ set: { city: "Pune" }, remove: ["pincode", "email"] });
  });

  it("rejects an empty profile patch and vault fields in a patch", () => {
    expect(UpdateProfileBodySchema.safeParse({ profile: {} }).success).toBe(false);
    expect(UpdateProfileBodySchema.safeParse({ profile: { pan_number: "X" } }).success).toBe(false);
  });

  it("validates conversation and message bodies", () => {
    expect(CreateConversationBodySchema.safeParse({ userId: crypto.randomUUID() }).success).toBe(true);
    expect(CreateConversationBodySchema.safeParse({ userId: "nope" }).success).toBe(false);
    expect(PostMessageBodySchema.parse({ text: "  hi  " }).text).toBe("hi");
    expect(PostMessageBodySchema.safeParse({ text: "   " }).success).toBe(false);
  });
});

describe("SiteEntrySchema", () => {
  it("accepts the Appendix A example entry", () => {
    expect(
      SiteEntrySchema.parse({
        siteId: "elec_complaint_stateX_providerY",
        authority: "Provider Y (state electricity distribution company)",
        region: { state: "State X", districts: ["A", "B"] },
        task_types: ["COMPLAINT", "STATUS_CHECK"],
        start_url: "https://example.gov.in/complaint",
        steps: ["Open 'Consumer Services'", "Choose 'Register Complaint'", "Enter consumer number"],
        required_fields: ["full_name", "mobile", "consumer_number"],
        upload_limits: "JPG, 20-100 KB",
        notes: "OTP goes to registered mobile",
        worksFromInstinct: false,
      }).siteId,
    ).toBe("elec_complaint_stateX_providerY");
  });
});
