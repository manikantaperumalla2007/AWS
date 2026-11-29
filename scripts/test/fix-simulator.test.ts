// Regression tests for review finding e2e-4: the simulator answered a STOP with
// nothing, so the backend never saw Instinct's reply to "Please stop this job."
// arrive after the lock moved on; and nothing sent a late DONE after a timeout.

import { DoneResultSchema, parseInstinctMessage, renderInstinctTask } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import { SCENARIOS, STOP_ACK, initialState, isFinished, react, type SimMessage, type SimStep } from "../lib/scenarios.js";

const task = renderInstinctTask(
  "J7K2Q9",
  {
    goal: "Check the status of my complaint",
    authority: "Provider Y",
    region: { state: "State X", district: "A", city: "" },
    start_url: "https://example.gov.in/status",
    flow: ["FILL"],
    steps: [],
    fields_needed: ["full_name"],
    free_text: {},
    expected_output: "complaint status",
  },
  { full_name: "Test User" },
).message;

const ctx = { referenceId: () => "SIM-LATE01" };
const msg = (kind: SimMessage["kind"], text: string): SimMessage => ({ kind, text });
const kinds = (steps: SimStep[]) =>
  steps.map((s) => (s.type === "image" ? `image:${s.label}` : parseInstinctMessage(s.text).map((e) => e.kind).join("+")));

describe("simulator STOP reply (e2e-4)", () => {
  it("answers STOP with the STATUS line real Instinct would send, in every scenario and phase", () => {
    expect(STOP_ACK).toBe("STATUS: Stopped as you asked.");
    expect(parseInstinctMessage(STOP_ACK)[0]).toMatchObject({ kind: "STATUS" });
    for (const scenario of SCENARIOS) {
      const fresh = react(initialState(scenario), msg("STOP", "Please stop this job."), ctx);
      expect(fresh.steps).toEqual([{ type: "text", text: STOP_ACK }]);
      const started = react(initialState(scenario), msg("TASK", task), ctx).state;
      const stopped = react(started, msg("STOP", "Please stop this job."), ctx);
      expect(stopped.steps).toEqual([{ type: "text", text: STOP_ACK }]);
      expect(stopped.late).toEqual([]);
      expect(isFinished(stopped.state)).toBe(true);
    }
  });
});

describe("timeout scenario and --late (e2e-4)", () => {
  it("opens the site and then stays silent, whatever the backend sends, until the STOP", () => {
    const opened = react(initialState("timeout"), msg("TASK", task), ctx);
    expect(kinds(opened.steps)).toEqual(["STATUS"]);
    expect(opened.state.phase).toBe("stuck");
    expect(isFinished(opened.state)).toBe(false);
    const nudged = react(opened.state, msg("REPLY", "Please continue."), ctx);
    expect(nudged.steps).toEqual([]);
    expect(nudged.state.phase).toBe("stuck");

    const stopped = react(nudged.state, msg("STOP", "Please stop this job."), ctx);
    expect(stopped.steps).toEqual([{ type: "text", text: STOP_ACK }]);
    expect(stopped.late).toEqual([]); // no --late: nothing more
    expect(isFinished(stopped.state)).toBe(true);
  });

  it("with --late, a DONE and its screenshot follow the STOP reply, for the job that was stopped", () => {
    const opened = react(initialState("timeout", { late: true }), msg("TASK", task), ctx);
    const stopped = react(opened.state, msg("STOP", "Please stop this job."), ctx);
    expect(stopped.steps).toEqual([{ type: "text", text: STOP_ACK }]);
    expect(kinds(stopped.late)).toEqual(["DONE", "image:result"]);
    const done = parseInstinctMessage((stopped.late[0] as { text: string }).text)[0]!;
    expect(done.kind === "DONE" && DoneResultSchema.parse(done.done)).toMatchObject({
      reference_id: "SIM-LATE01",
      page_url: "https://example.gov.in/status",
      screenshots: ["result"],
    });
    expect(stopped.state.phase).toBe("stopped");

    // Only once: a later STOP or message brings nothing more late.
    expect(react(stopped.state, msg("STOP", "Please stop this job."), ctx).late).toEqual([]);
    expect(react(stopped.state, msg("REPLY", "confirm"), ctx).steps).toEqual([]);
  });

  it("keeps --late across a new TASK, and only a stuck job sends anything late", () => {
    const first = react(initialState("timeout", { late: true }), msg("TASK", task), ctx).state;
    const second = react(first, msg("TASK", task), ctx).state;
    expect(second.late).toBe(true);
    expect(react(initialState("timeout", { late: true }), msg("STOP", "Please stop this job."), ctx).late).toEqual([]);
  });
});
