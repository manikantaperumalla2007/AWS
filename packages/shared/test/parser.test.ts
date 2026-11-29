import { describe, expect, it } from "vitest";
import { extractFirstJsonObject, parseInstinctMessage } from "../src/parser.js";

describe("parseInstinctMessage: prefixes", () => {
  it("parses a plain STATUS", () => {
    expect(parseInstinctMessage("STATUS: Opening the portal")).toEqual([
      { kind: "STATUS", text: "Opening the portal", raw: "STATUS: Opening the portal" },
    ]);
  });

  it("is case-insensitive and allows spaces before the colon", () => {
    const [e] = parseInstinctMessage("status : logging in");
    expect(e).toMatchObject({ kind: "STATUS", text: "logging in" });
  });

  it.each([
    ["*STATUS:* Opening the portal"],
    ["*STATUS*: Opening the portal"],
    ["_STATUS:_ Opening the portal"],
    ["**STATUS:** Opening the portal"],
    ["  *_STATUS_*: Opening the portal"],
    ["~STATUS:~ Opening the portal"],
  ])("handles WhatsApp formatting around the prefix: %s", (msg) => {
    const events = parseInstinctMessage(msg);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "STATUS", text: "Opening the portal" });
  });

  it.each([["✅ DONE: {}"], ["🔹STATUS: x"], ["👍🏽 STATUS: x"], ["1️⃣ STATUS: x"], ["🇮🇳 STATUS: x"], ["👨‍💻 STATUS: x"]])(
    "strips leading emoji: %s",
    (msg) => {
      const [e] = parseInstinctMessage(msg);
      expect(e!.kind).not.toBe("UNTAGGED");
    },
  );

  it("parses IMPROVISED and PAYMENT_READY", () => {
    const events = parseInstinctMessage("IMPROVISED: used site search\nPAYMENT_READY: Rs 50 at https://pay.gov.in/x");
    expect(events.map((e) => e.kind)).toEqual(["IMPROVISED", "PAYMENT_READY"]);
    expect(events[1]!.text).toBe("Rs 50 at https://pay.gov.in/x");
  });

  it.each([
    ["NEED_INPUT[OTP]: Please share the OTP sent to XXXXXX4821", "OTP"],
    ["NEED_INPUT [ captcha ] : can't read it", "CAPTCHA"],
    ["need_input[consent]: Agree to terms?", "CONSENT"],
    ["*NEED_INPUT[CHOICE]:* 1) Billing 2) Meter", "CHOICE"],
    ["NEED_INPUT[CONFIRM_SUBMIT]: name=A", "CONFIRM_SUBMIT"],
    ["NEED_INPUT[HELP]: stuck", "HELP"],
    ["NEED_INPUT[INFO]: which district?", "INFO"],
    ["NEED_INPUT[PAYMENT]: Rs 20", "PAYMENT"],
  ])("parses %s", (msg, needType) => {
    const [e] = parseInstinctMessage(msg);
    expect(e).toMatchObject({ kind: "NEED_INPUT", needType });
  });

  it("treats an unknown NEED_INPUT type as UNTAGGED", () => {
    const [e] = parseInstinctMessage("NEED_INPUT[PASSWORD]: what is it?");
    expect(e!.kind).toBe("UNTAGGED");
  });
});

describe("parseInstinctMessage: unknown and missing prefixes", () => {
  it("returns UNTAGGED for a message with no prefix", () => {
    expect(parseInstinctMessage("Hi, which state is this for?")).toEqual([
      { kind: "UNTAGGED", text: "Hi, which state is this for?", raw: "Hi, which state is this for?" },
    ]);
  });

  it("returns UNTAGGED for an unknown prefix", () => {
    const [e] = parseInstinctMessage("PROGRESS: 50%");
    expect(e).toMatchObject({ kind: "UNTAGGED", text: "PROGRESS: 50%" });
  });

  it("does not match a prefix that is not at the start of a line", () => {
    const [e] = parseInstinctMessage("I will send STATUS: updates soon");
    expect(e!.kind).toBe("UNTAGGED");
  });

  it("does not match a prefix without a colon", () => {
    expect(parseInstinctMessage("DONE with the first page")[0]!.kind).toBe("UNTAGGED");
  });

  it("returns no events for an empty or blank message", () => {
    expect(parseInstinctMessage("")).toEqual([]);
    expect(parseInstinctMessage("  \n \n")).toEqual([]);
  });
});

describe("parseInstinctMessage: several prefixes in one message", () => {
  it("splits at every prefixed line and keeps continuation lines with their event", () => {
    const msg = [
      "STATUS: Logged in",
      "Now on the complaints page",
      "IMPROVISED: closed a popup",
      "NEED_INPUT[CHOICE]: Pick a category:",
      "1) Billing",
      "2) Meter",
    ].join("\n");
    const events = parseInstinctMessage(msg);
    expect(events.map((e) => e.kind)).toEqual(["STATUS", "IMPROVISED", "NEED_INPUT"]);
    expect(events[0]!.text).toBe("Logged in\nNow on the complaints page");
    expect(events[2]!.text).toBe("Pick a category:\n1) Billing\n2) Meter");
  });

  it("makes text before the first prefix its own UNTAGGED event", () => {
    const events = parseInstinctMessage("Okay!\nSTATUS: starting");
    expect(events.map((e) => e.kind)).toEqual(["UNTAGGED", "STATUS"]);
    expect(events[0]!.text).toBe("Okay!");
  });

  it("handles CRLF line endings", () => {
    expect(parseInstinctMessage("STATUS: a\r\nSTATUS: b").map((e) => e.text)).toEqual(["a", "b"]);
  });
});

describe("parseInstinctMessage: DONE", () => {
  it("extracts and parses the DONE JSON", () => {
    const msg =
      'DONE: {"result":"Complaint registered","reference_id":"CMP123","page_url":"https://x.gov.in","screenshots":["form","confirmation"],"notes":""}';
    const [e] = parseInstinctMessage(msg);
    expect(e!.kind).toBe("DONE");
    if (e?.kind !== "DONE") return;
    expect(e.done).toMatchObject({ result: "Complaint registered", reference_id: "CMP123" });
    expect(e.doneJson).toContain('"CMP123"');
  });

  it("finds the JSON when there is text around it and it spans lines", () => {
    const msg = 'DONE: Here you go\n{\n  "result": "ok {not a brace issue}",\n  "reference_id": "R-9"\n}\nThanks!';
    const [e] = parseInstinctMessage(msg);
    if (e?.kind !== "DONE") throw new Error("expected DONE");
    expect(e.done).toEqual({ result: "ok {not a brace issue}", reference_id: "R-9" });
  });

  it("parses JSON typed with curly quotes", () => {
    const [e] = parseInstinctMessage("DONE: {“result”:“filed”,“reference_id”:“A1”}");
    if (e?.kind !== "DONE") throw new Error("expected DONE");
    expect(e.done).toEqual({ result: "filed", reference_id: "A1" });
  });

  it("keeps the raw text when the JSON is broken", () => {
    const msg = 'DONE: {"result":"Complaint registered", "reference_id": CMP123}';
    const [e] = parseInstinctMessage(msg);
    if (e?.kind !== "DONE") throw new Error("expected DONE");
    expect(e.done).toBeNull();
    expect(e.raw).toBe(msg);
    expect(e.text).toContain("CMP123");
  });

  it("keeps the raw text when the JSON is never closed", () => {
    const [e] = parseInstinctMessage('DONE: {"result":"ok"');
    if (e?.kind !== "DONE") throw new Error("expected DONE");
    expect(e.done).toBeNull();
    expect(e.doneJson).toBeNull();
  });

  it("handles a DONE with no JSON at all", () => {
    const [e] = parseInstinctMessage("DONE: complaint filed, number CMP77");
    if (e?.kind !== "DONE") throw new Error("expected DONE");
    expect(e.done).toBeNull();
    expect(e.text).toBe("complaint filed, number CMP77");
  });

  it("does not accept a JSON array as the DONE object", () => {
    const [e] = parseInstinctMessage("DONE: [1,2]");
    if (e?.kind !== "DONE") throw new Error("expected DONE");
    expect(e.done).toBeNull();
  });

  // As JS numbers they would lose digits, and DynamoDB can't store them.
  it("keeps 16+ digit numbers exact, as strings", () => {
    const [e] = parseInstinctMessage('DONE: {"result":"ok","reference_id":20261129000123456789,"n":12}');
    if (e?.kind !== "DONE") throw new Error("expected DONE");
    expect(e.done).toEqual({ result: "ok", reference_id: "20261129000123456789", n: 12 });
  });

  it("keeps long numbers in lists and negative ones exact too, and leaves decimals alone", () => {
    const [e] = parseInstinctMessage('DONE: {"ids":[12345678901234567890,7],"balance":-12345678901234567,"amount":1234567890123456.5}');
    if (e?.kind !== "DONE") throw new Error("expected DONE");
    expect(e.done).toEqual({ ids: ["12345678901234567890", 7], balance: "-12345678901234567", amount: 1234567890123456.5 });
  });

  it("leaves a long number inside a text value alone", () => {
    const [e] = parseInstinctMessage(
      'DONE: {"result":"Application no: 20261129000123456789, submitted","reference_id":20261129000123456789}',
    );
    if (e?.kind !== "DONE") throw new Error("expected DONE");
    expect(e.done).toEqual({
      result: "Application no: 20261129000123456789, submitted",
      reference_id: "20261129000123456789",
    });
    const [curly] = parseInstinctMessage("DONE: {“result”:“ref: 1234567890123456789, ok”,“reference_id”:1234567890123456789}");
    if (curly?.kind !== "DONE") throw new Error("expected DONE");
    expect(curly.done).toEqual({ result: "ref: 1234567890123456789, ok", reference_id: "1234567890123456789" });
  });
});

describe("parseInstinctMessage: FAILED", () => {
  it("takes the first token as the code and the rest as the reason", () => {
    const [e] = parseInstinctMessage("FAILED: SITE_DOWN The portal returns 503 since 10 minutes");
    expect(e).toMatchObject({
      kind: "FAILED",
      code: "SITE_DOWN",
      knownCode: true,
      reason: "The portal returns 503 since 10 minutes",
    });
  });

  it("normalizes case and trailing punctuation on the code", () => {
    const [e] = parseInstinctMessage("*FAILED:* otp_bug: rejected twice");
    expect(e).toMatchObject({ kind: "FAILED", code: "OTP_BUG", reason: "rejected twice" });
  });

  it("keeps an unknown code-looking token but flags it", () => {
    const [e] = parseInstinctMessage("FAILED: PORTAL_ERROR weird page");
    expect(e).toMatchObject({ code: "PORTAL_ERROR", knownCode: false, reason: "weird page" });
  });

  it("uses UNKNOWN when there is no code", () => {
    const [e] = parseInstinctMessage("FAILED: the site is down");
    expect(e).toMatchObject({ code: "UNKNOWN", knownCode: false, reason: "the site is down" });
  });

  it("handles a bare FAILED: like any FAILED without a code", () => {
    const [e] = parseInstinctMessage("FAILED:");
    expect(e).toMatchObject({ kind: "FAILED", code: "UNKNOWN", knownCode: false, reason: "" });
  });
});

describe("extractFirstJsonObject", () => {
  it("ignores braces inside strings and escaped quotes", () => {
    expect(extractFirstJsonObject('x {"a":"}\\"{","b":{"c":1}} y {"d":2}')).toBe('{"a":"}\\"{","b":{"c":1}}');
  });

  it("returns null without a balanced object", () => {
    expect(extractFirstJsonObject("no json")).toBeNull();
    expect(extractFirstJsonObject('{"a": {')).toBeNull();
  });
});
