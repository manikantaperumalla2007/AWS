import { describe, expect, it } from "vitest";
import type { ApiJobEvent } from "../../services/api/src/lib/api-types.js";
import {
  EVENT_TEXT_MAX,
  colourEnabled,
  formatClock,
  formatEventLine,
  formatStatusChange,
  makePalette,
  oneLine,
  summariseMeta,
} from "../lib/format.js";

const plain = makePalette(false);
const UTC = "UTC";

const event = (over: Partial<ApiJobEvent>): ApiJobEvent => ({
  sk: "2026-11-29T09:05:07.123Z#01J",
  at: "2026-11-29T09:05:07.123Z",
  from: "instinct",
  kind: "STATUS",
  text: "Opening the website.",
  meta: {},
  ...over,
});

describe("formatClock", () => {
  it("formats HH:MM:SS in 24-hour time", () => {
    expect(formatClock("2026-11-29T21:05:07.999Z", UTC)).toBe("21:05:07");
    expect(formatClock("2026-11-29T00:00:00Z", "Asia/Kolkata")).toBe("05:30:00");
    expect(formatClock("not a date", UTC)).toBe("--:--:--");
  });
});

describe("oneLine", () => {
  it("collapses whitespace and truncates with an ellipsis", () => {
    expect(oneLine("  a\n\n b\t c  ", 50)).toBe("a b c");
    expect(oneLine("abcdef", 4)).toBe("abc…");
    expect(oneLine("abcd", 4)).toBe("abcd");
  });
});

describe("summariseMeta", () => {
  it("shows short values, list sizes and elided objects; hides noisy keys and empty values", () => {
    expect(
      summariseMeta({
        needType: "OTP",
        verified: false,
        attempts: 1,
        flow: ["LOGIN_OTP", "FILL"],
        screenshots: Array.from({ length: 20 }, (_, i) => `jobs/J1/${i}.png`),
        done: { result: "x" },
        waMessageId: "ABC",
        original: "leaked text",
        empty: "",
        nothing: null,
      }),
    ).toBe("needType=OTP verified=false attempts=1 flow=[LOGIN_OTP,FILL] screenshots=[20] done={…}");
    expect(summariseMeta(undefined)).toBe("");
  });

  it("keeps the summary short", () => {
    const meta = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`key${i}`, "value"]));
    expect(summariseMeta(meta).length).toBeLessThanOrEqual(140);
  });
});

describe("formatEventLine", () => {
  it('prints "HH:MM:SS  from  KIND  text  meta" with aligned columns', () => {
    expect(formatEventLine(event({}), plain, UTC)).toBe("09:05:07  instinct  STATUS            Opening the website.");
    expect(
      formatEventLine(event({ from: "router", kind: "SUPERVISOR", text: "Fields match", meta: { action: "reply_to_agent" } }), plain, UTC),
    ).toBe("09:05:07  router    SUPERVISOR        Fields match  action=reply_to_agent");
  });

  it("shows the need type in the kind and not again in the meta", () => {
    const line = formatEventLine(event({ kind: "NEED_INPUT", text: "OTP sent", meta: { needType: "OTP", waMessageId: "x" } }), plain, UTC);
    expect(line).toBe("09:05:07  instinct  NEED_INPUT[OTP]   OTP sent");
  });

  it("puts multi-line text on one line, truncated to 200 chars", () => {
    const long = `[JOB J1] task\nGOAL: x\n${"y".repeat(400)}`;
    const line = formatEventLine(event({ from: "system", kind: "TASK_SENT", text: long }), plain, UTC);
    const text = line.slice("09:05:07  system    TASK_SENT         ".length);
    expect(text).not.toContain("\n");
    expect(text.length).toBe(EVENT_TEXT_MAX);
    expect(text.startsWith("[JOB J1] task GOAL: x yyy")).toBe(true);
    expect(text.endsWith("…")).toBe(true);
  });

  it("adds ANSI colours only when enabled", () => {
    const coloured = formatEventLine(event({ kind: "FAILED", text: "SITE_DOWN" }), makePalette(true), UTC);
    expect(coloured).toContain("\x1b[31m");
    expect(coloured.replace(/\x1b\[\d+m/g, "")).toBe(formatEventLine(event({ kind: "FAILED", text: "SITE_DOWN" }), plain, UTC));
  });
});

describe("formatStatusChange", () => {
  it("shows the first status, then transitions with pending type or failure", () => {
    const at = "2026-11-29T09:05:07Z";
    expect(formatStatusChange(at, null, { status: "SENT", pending: null, failure: null }, plain, UTC)).toBe(
      "09:05:07  job       STATUS            SENT",
    );
    expect(formatStatusChange(at, "RUNNING", { status: "WAITING_USER", pending: { type: "OTP" }, failure: null }, plain, UTC)).toBe(
      "09:05:07  job       STATUS            RUNNING -> WAITING_USER (waiting for OTP)",
    );
    expect(
      formatStatusChange(at, "RUNNING", { status: "FAILED", pending: null, failure: { code: "TIMEOUT", reason: "No reply" } }, plain, UTC),
    ).toContain("RUNNING -> FAILED (TIMEOUT: No reply)");
  });
});

describe("colourEnabled", () => {
  it("is off with NO_COLOR or without a TTY", () => {
    expect(colourEnabled({}, true)).toBe(true);
    expect(colourEnabled({ NO_COLOR: "1" }, true)).toBe(false);
    expect(colourEnabled({}, false)).toBe(false);
  });
});
