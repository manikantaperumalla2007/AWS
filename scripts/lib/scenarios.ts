// Scripted Instinct behaviour for scripts/fake-instinct.ts, as a pure state
// machine: (state, message from the backend) -> (next state, replies to send).
// Replies use the Appendix B prefixes exactly as real Instinct would, so the
// backend's parser, routing table, supervisor and stages all get exercised.
//
// The TASK text holds filled profile values. They are parsed only to build a
// CONFIRM_SUBMIT summary, and masked there, so the simulator never echoes a
// full profile value back into the job log or the LLM.
//
// Like real Instinct (Appendix B: every reply starts with a prefix), it answers a
// STOP with a STATUS line, which arrives after the backend has let go of the job.

import { VAULT_PHRASE, type OutboundKind } from "@govagent/shared";

export const SCENARIOS = ["lookup", "otp", "choice", "fail", "captcha", "timeout"] as const;
export type ScenarioName = (typeof SCENARIOS)[number];

export type SimStep = { type: "text"; text: string } | { type: "image"; label: string };

export type SimPhase =
  | "await_task"
  | "await_otp"
  | "await_choice"
  | "await_captcha"
  | "await_confirm"
  /** timeout scenario: went quiet after opening the site, until told to stop. */
  | "stuck"
  | "finished"
  | "stopped";

export interface TaskDetail {
  field: string;
  value: string;
  vault: boolean;
}

export interface TaskInfo {
  pageUrl: string;
  details: TaskDetail[];
  /** TEXT TO USE, or "" when the task has none. */
  freeText: string;
}

export interface SimState {
  scenario: ScenarioName;
  phase: SimPhase;
  task: TaskInfo | null;
  /** Last DONE / FAILED line, sent again if the backend follows up after the end. */
  finalText: string | null;
  /** timeout scenario (--late): after the STOP, a DONE and its screenshot still arrive. */
  late: boolean;
}

export interface SimReaction {
  state: SimState;
  steps: SimStep[];
  /** Sent after a delay, once the backend message is dealt with (the late DONE). */
  late: SimStep[];
}

export interface SimContext {
  /** Reference number for a "submitted" complaint, e.g. "SIM-4K7Q2Z". */
  referenceId(): string;
}

export interface SimMessage {
  kind: OutboundKind;
  text: string;
}

export const SIM_LAST4 = "4821";
/** Reply to "Please stop this job." */
export const STOP_ACK = "STATUS: Stopped as you asked.";
const FALLBACK_URL = "https://example.gov.in/";

export function initialState(scenario: ScenarioName, opts: { late?: boolean } = {}): SimState {
  return { scenario, phase: "await_task", task: null, finalText: null, late: opts.late ?? false };
}

/** True once the job is over from the simulator's side (DONE / FAILED sent, or told to stop). */
export function isFinished(state: SimState): boolean {
  return state.phase === "finished" || state.phase === "stopped";
}

// ---------------------------------------------------------------------------
// Reading the Appendix B task message
// ---------------------------------------------------------------------------

export function parseTask(text: string): TaskInfo {
  const pageUrl = /^SITE:\s*(https?:\/\/[^\s|]+)/m.exec(text)?.[1] ?? FALLBACK_URL;
  const detailsLine = /^DETAILS:[ \t]*(.*)$/m.exec(text)?.[1]?.trim() ?? "none";
  const details: TaskDetail[] =
    detailsLine === "none" || detailsLine === ""
      ? []
      : detailsLine.split(/;\s+/).flatMap((part) => {
          const m = /^([a-z][a-z0-9_]*):\s*(.*)$/.exec(part.trim());
          return m ? [{ field: m[1]!, value: m[2]!.trim(), vault: m[2]!.trim() === VAULT_PHRASE }] : [];
        });
  const free = /^TEXT TO USE:[ \t]*([\s\S]*?)\n(?=RETURN:)/m.exec(text)?.[1]?.trim() ?? "";
  return { pageUrl, details, freeText: free === "none" ? "" : free };
}

/** "9000004821" -> "XXXXXX4821", "Asha Verma" -> "A*** V****". */
export function maskValue(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.length >= 4 && digits.length >= value.replace(/[\s+\-()]/g, "").length - 1) {
    return "X".repeat(Math.max(2, digits.length - 4)) + digits.slice(-4);
  }
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0) + "*".repeat(w.length - 1))
    .join(" ");
}

function confirmSubmitText(task: TaskInfo | null): string {
  const details = task?.details.length
    ? task.details
    : [{ field: "full_name", value: "", vault: false }, { field: "mobile", value: "", vault: false }];
  const lines = details.map((d) => `- ${d.field}: ${d.vault ? "(saved in your vault)" : d.value ? maskValue(d.value) : "(filled)"}`);
  if (task?.freeText) lines.push(`- description: ${task.freeText.replace(/\s+/g, " ").slice(0, 300)}`);
  return [
    "NEED_INPUT[CONFIRM_SUBMIT]: Please confirm these details before I submit:",
    ...lines,
    'Reply "confirm" to submit.',
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Scripted replies
// ---------------------------------------------------------------------------

const text = (t: string): SimStep => ({ type: "text", text: t });
const image = (label: string): SimStep => ({ type: "image", label });

function done(payload: Record<string, unknown>): string {
  return `DONE: ${JSON.stringify(payload)}`;
}

const SITE_DOWN = 'FAILED: SITE_DOWN The website shows "503 Service Unavailable" after 3 retries.';

function submittedDone(state: SimState, ctx: SimContext): string {
  return done({
    result: "Complaint registered",
    reference_id: ctx.referenceId(),
    page_url: state.task?.pageUrl ?? FALLBACK_URL,
    screenshots: ["form", "confirmation"],
    notes: "simulated",
  });
}

function lookupDone(state: SimState, ctx: SimContext): string {
  return done({
    result: "Status: Under review, last updated today",
    reference_id: ctx.referenceId(),
    page_url: state.task?.pageUrl ?? FALLBACK_URL,
    screenshots: ["result"],
    notes: "simulated",
  });
}

function to(
  state: SimState,
  phase: SimPhase,
  steps: SimStep[],
  finalText: string | null = state.finalText,
  late: SimStep[] = [],
): SimReaction {
  return { state: { ...state, phase, finalText }, steps, late };
}

/** Replies to a new TASK, per scenario. */
function start(state: SimState, ctx: SimContext): SimReaction {
  const opening = text("STATUS: Opening the website.");
  switch (state.scenario) {
    case "lookup": {
      // DONE before its screenshot: exercises the backend's wait-for-images path.
      const final = lookupDone(state, ctx);
      return to(state, "finished", [opening, text(final), image("result")], final);
    }
    case "otp":
      return to(state, "await_otp", [
        opening,
        text("STATUS: Logging in with the registered mobile number."),
        text(`NEED_INPUT[OTP]: OTP sent to XXXXXX${SIM_LAST4}. Please share it.`),
      ]);
    case "choice":
      return to(state, "await_choice", [
        opening,
        text(
          "NEED_INPUT[CHOICE]: The complaint category has these options:\n" +
            "1) Billing - Wrong bill amount\n2) Billing - Meter reading\n3) Supply - No power\nWhich one should I pick?",
        ),
      ]);
    case "fail":
      return to(state, "finished", [opening, text(SITE_DOWN)], SITE_DOWN);
    case "captcha":
      // Question before its image: exercises the backend's needsImage path.
      return to(state, "await_captcha", [
        opening,
        text("NEED_INPUT[CAPTCHA]: I couldn't read the captcha after 2 tries. Screenshot attached."),
        image("captcha"),
      ]);
    case "timeout":
      // Silent after this: the backend's 10-minute silence timeout ends the job with a STOP.
      return to(state, "stuck", [opening]);
  }
}

/** Acknowledges a STOP. A stuck timeout job with --late finishes anyway: its DONE and screenshot come later. */
function stop(state: SimState, ctx: SimContext): SimReaction {
  if (state.phase === "stuck" && state.late) {
    return to(state, "stopped", [text(STOP_ACK)], state.finalText, [text(lookupDone(state, ctx)), image("result")]);
  }
  return to(state, "stopped", [text(STOP_ACK)]);
}

/** Next state and replies for one message from the backend. */
export function react(state: SimState, msg: SimMessage, ctx: SimContext): SimReaction {
  if (msg.kind === "STOP") return stop(state, ctx);
  if (msg.kind === "TASK") return start({ ...initialState(state.scenario, { late: state.late }), task: parseTask(msg.text) }, ctx);

  switch (state.phase) {
    case "await_task":
    case "stuck":
    case "stopped":
      return to(state, state.phase, []);
    case "await_otp":
      if (msg.kind === "OTP" || /^\s*OTP\s*:/i.test(msg.text)) {
        return to(state, "await_confirm", [text("STATUS: Filling the form."), text(confirmSubmitText(state.task))]);
      }
      return to(state, "await_otp", [text("STATUS: Waiting for the OTP.")]);
    case "await_choice":
      return to(state, "await_confirm", [
        text("STATUS: Selected the category. Filling the form."),
        text(confirmSubmitText(state.task)),
      ]);
    case "await_captcha":
      if (msg.kind === "CAPTCHA" || /^\s*captcha text\s*:/i.test(msg.text)) {
        const final = lookupDone(state, ctx);
        return to(state, "finished", [text("STATUS: Captcha accepted, fetching the status."), image("result"), text(final)], final);
      }
      return to(state, "await_captcha", [text("STATUS: Waiting for the captcha text.")]);
    case "await_confirm":
      if (/\bconfirm/i.test(msg.text)) {
        const final = submittedDone(state, ctx);
        return to(state, "finished", [image("form"), image("confirmation"), text(final)], final);
      }
      return to(state, "await_confirm", [text("STATUS: Updated the form as asked."), text(confirmSubmitText(state.task))]);
    case "finished":
      // A follow-up after the end (retry request, "get the reference number"): same outcome again.
      return to(state, "finished", state.finalText ? [text("STATUS: Tried again."), text(state.finalText)] : []);
  }
}
