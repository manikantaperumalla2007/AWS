import { parseInstinctMessage, renderInstinctTask, extractLast4, DoneResultSchema } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import {
  SCENARIOS,
  initialState,
  isFinished,
  maskValue,
  parseTask,
  react,
  type ScenarioName,
  type SimMessage,
  type SimReaction,
  type SimState,
  type SimStep,
} from "../lib/scenarios.js";

const profile = { full_name: "Test User", mobile: "9000004821", consumer_number: "0000123456" };
const task = renderInstinctTask(
  "J7K2Q9",
  {
    goal: "Register a complaint about a wrong electricity bill",
    authority: "Provider Y",
    region: { state: "State X", district: "A", city: "" },
    start_url: "https://example.gov.in/complaint",
    flow: ["LOGIN_OTP", "FILL", "SUBMIT"],
    steps: [],
    fields_needed: ["full_name", "mobile", "consumer_number", "aadhaar"],
    free_text: { complaint: "My October bill is far too high." },
    expected_output: "complaint number",
  },
  profile,
).message;

const ctx = { referenceId: () => "SIM-TEST01" };
const msg = (kind: SimMessage["kind"], text: string): SimMessage => ({ kind, text });
const texts = (steps: SimStep[]) => steps.flatMap((s) => (s.type === "text" ? [s.text] : []));
const images = (steps: SimStep[]) => steps.flatMap((s) => (s.type === "image" ? [s.label] : []));
/** Event kinds the backend parser will see, e.g. "STATUS", "NEED_INPUT[OTP]". */
const kinds = (steps: SimStep[]) =>
  texts(steps).flatMap((t) => parseInstinctMessage(t).map((e) => (e.kind === "NEED_INPUT" ? `NEED_INPUT[${e.needType}]` : e.kind)));

function run(scenario: ScenarioName, ...messages: SimMessage[]): { state: SimState; reactions: SimReaction[] } {
  let state = initialState(scenario);
  const reactions: SimReaction[] = [];
  for (const m of messages) {
    const r = react(state, m, ctx);
    reactions.push(r);
    state = r.state;
  }
  return { state, reactions };
}

function doneOf(steps: SimStep[]) {
  const done = parseInstinctMessage(texts(steps).at(-1)!)[0]!;
  expect(done.kind).toBe("DONE");
  return DoneResultSchema.parse(done.kind === "DONE" ? done.done : null);
}

describe("parseTask", () => {
  it("reads the page URL, the details and the free text from an Appendix B message", () => {
    const info = parseTask(task);
    expect(info.pageUrl).toBe("https://example.gov.in/complaint");
    expect(info.details).toEqual([
      { field: "full_name", value: "Test User", vault: false },
      { field: "mobile", value: "9000004821", vault: false },
      { field: "consumer_number", value: "0000123456", vault: false },
      { field: "aadhaar", value: "use the one saved in your vault", vault: true },
    ]);
    expect(info.freeText).toBe("complaint: My October bill is far too high.");
  });

  it("falls back safely on text that isn't a task", () => {
    expect(parseTask("hello")).toEqual({ pageUrl: "https://example.gov.in/", details: [], freeText: "" });
  });
});

describe("maskValue", () => {
  it("keeps the last 4 digits of numbers and the initials of words", () => {
    expect(maskValue("9000004821")).toBe("XXXXXX4821");
    expect(maskValue("+91 90000 04821")).toBe("XXXXXXXX4821");
    expect(maskValue("Test User")).toBe("T*** U***");
    expect(maskValue("12 Sample Street")).toBe("1* S***** S*****");
  });
});

describe("scenario state machine", () => {
  it("lookup: STATUS, DONE, then its screenshot; finished", () => {
    const { state, reactions } = run("lookup", msg("TASK", task));
    const steps = reactions[0]!.steps;
    expect(kinds(steps)).toEqual(["STATUS", "DONE"]);
    expect(steps.map((s) => s.type)).toEqual(["text", "text", "image"]);
    expect(images(steps)).toEqual(["result"]);
    expect(doneOf(steps.slice(0, 2))).toMatchObject({
      reference_id: "SIM-TEST01",
      page_url: "https://example.gov.in/complaint",
      screenshots: ["result"],
      notes: "simulated",
    });
    expect(isFinished(state)).toBe(true);
  });

  it("otp: login, OTP request, form, confirm summary, then 2 screenshots and DONE", () => {
    const start = run("otp", msg("TASK", task));
    expect(kinds(start.reactions[0]!.steps)).toEqual(["STATUS", "STATUS", "NEED_INPUT[OTP]"]);
    expect(extractLast4(texts(start.reactions[0]!.steps)[2]!)).toBe("4821");
    expect(start.state.phase).toBe("await_otp");

    // Something other than the OTP: keep waiting.
    const notYet = react(start.state, msg("REPLY", "Please continue."), ctx);
    expect(notYet.state.phase).toBe("await_otp");
    expect(kinds(notYet.steps)).toEqual(["STATUS"]);

    const afterOtp = react(start.state, msg("OTP", "OTP: 123456"), ctx);
    expect(kinds(afterOtp.steps)).toEqual(["STATUS", "NEED_INPUT[CONFIRM_SUBMIT]"]);
    expect(texts(afterOtp.steps)[0]).toBe("STATUS: Filling the form.");
    const summary = texts(afterOtp.steps)[1]!;
    expect(summary).toContain("- full_name: T*** U***");
    expect(summary).toContain("- mobile: XXXXXX4821");
    expect(summary).toContain("- aadhaar: (saved in your vault)");
    expect(summary).toContain("- description: complaint: My October bill is far too high.");
    for (const value of Object.values(profile)) expect(summary).not.toContain(value);
    expect(afterOtp.state.phase).toBe("await_confirm");

    const changed = react(afterOtp.state, msg("REPLY", "Please change the category."), ctx);
    expect(changed.state.phase).toBe("await_confirm");
    expect(kinds(changed.steps)).toEqual(["STATUS", "NEED_INPUT[CONFIRM_SUBMIT]"]);

    const confirmed = react(afterOtp.state, msg("REPLY", "Confirm"), ctx);
    expect(confirmed.steps.map((s) => s.type)).toEqual(["image", "image", "text"]);
    expect(images(confirmed.steps)).toEqual(["form", "confirmation"]);
    expect(doneOf(confirmed.steps)).toEqual({
      result: "Complaint registered",
      reference_id: "SIM-TEST01",
      page_url: "https://example.gov.in/complaint",
      screenshots: ["form", "confirmation"],
      notes: "simulated",
    });
    expect(isFinished(confirmed.state)).toBe(true);

    // A follow-up after DONE gets the same DONE again (same reference number).
    const again = react(confirmed.state, msg("REPLY", "Please check the status page for the reference number."), ctx);
    expect(kinds(again.steps)).toEqual(["STATUS", "DONE"]);
    expect(texts(again.steps)[1]).toBe(texts(confirmed.steps)[0]);
  });

  it("choice: asks NEED_INPUT[CHOICE] first, then goes to the confirm step", () => {
    const { state, reactions } = run("choice", msg("TASK", task), msg("REPLY", "Pick 1) Billing - Wrong bill amount"));
    expect(kinds(reactions[0]!.steps)).toEqual(["STATUS", "NEED_INPUT[CHOICE]"]);
    expect(texts(reactions[0]!.steps)[1]).toContain("1) Billing - Wrong bill amount");
    expect(kinds(reactions[1]!.steps)).toEqual(["STATUS", "NEED_INPUT[CONFIRM_SUBMIT]"]);
    expect(state.phase).toBe("await_confirm");
  });

  it("fail: FAILED SITE_DOWN, and again when asked to retry", () => {
    const { state, reactions } = run("fail", msg("TASK", task), msg("REPLY", "Please try once more."));
    const failed = parseInstinctMessage(texts(reactions[0]!.steps)[1]!)[0]!;
    expect(failed).toMatchObject({ kind: "FAILED", code: "SITE_DOWN", knownCode: true });
    expect(kinds(reactions[1]!.steps)).toEqual(["STATUS", "FAILED"]);
    expect(isFinished(state)).toBe(true);
  });

  it("captcha: question then image; the answer leads to a result screenshot and DONE", () => {
    const { state, reactions } = run("captcha", msg("TASK", task), msg("CAPTCHA", "Captcha text: ab12"));
    expect(kinds(reactions[0]!.steps)).toEqual(["STATUS", "NEED_INPUT[CAPTCHA]"]);
    expect(reactions[0]!.steps.at(-1)).toEqual({ type: "image", label: "captcha" });
    expect(reactions[1]!.steps.map((s) => s.type)).toEqual(["text", "image", "text"]);
    expect(doneOf(reactions[1]!.steps).screenshots).toEqual(["result"]);
    expect(isFinished(state)).toBe(true);
  });

  it("STOP ends any scenario with a STATUS reply, as real Instinct does, and later messages are ignored", () => {
    for (const scenario of SCENARIOS) {
      const { state, reactions } = run(scenario, msg("TASK", task), msg("STOP", "Please stop this job."), msg("REPLY", "confirm"));
      expect(reactions[1]!.steps).toEqual([{ type: "text", text: "STATUS: Stopped as you asked." }]);
      expect(reactions[1]!.late).toEqual([]);
      expect(reactions[2]!.steps).toEqual([]);
      expect(state.phase).toBe("stopped");
      expect(isFinished(state)).toBe(true);
    }
  });

  it("ignores messages before a TASK and restarts on a new TASK", () => {
    const early = react(initialState("otp"), msg("REPLY", "confirm"), ctx);
    expect(early.steps).toEqual([]);
    expect(early.state.phase).toBe("await_task");
    const { state } = run("otp", msg("TASK", task), msg("OTP", "OTP: 1"), msg("TASK", task));
    expect(state.phase).toBe("await_otp");
  });

  it("every text reply starts with a prefix the backend parser recognises", () => {
    for (const scenario of SCENARIOS) {
      const { reactions } = run(scenario, msg("TASK", task), msg("OTP", "OTP: 1"), msg("REPLY", "1"), msg("REPLY", "confirm"));
      for (const r of reactions) for (const t of texts(r.steps)) expect(parseInstinctMessage(t)[0]!.kind).not.toBe("UNTAGGED");
    }
  });
});
