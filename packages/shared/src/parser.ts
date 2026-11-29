// Section 5.1: parse one WhatsApp message from Instinct into events.

import { FAILURE_CODES, NEED_TYPES, SIMPLE_PREFIXES, type NeedType, type SimplePrefix } from "./constants.js";

export type ParsedEvent =
  | { kind: Exclude<SimplePrefix, "DONE" | "FAILED">; text: string; raw: string }
  | { kind: "NEED_INPUT"; needType: NeedType; text: string; raw: string }
  | { kind: "DONE"; text: string; raw: string; done: Record<string, unknown> | null; doneJson: string | null }
  | { kind: "FAILED"; code: string; knownCode: boolean; reason: string; text: string; raw: string }
  | { kind: "UNTAGGED"; text: string; raw: string };

// Leading characters ignored before matching a prefix: whitespace, WhatsApp
// formatting (* bold, _ italic, ~ strike, ` mono), keycaps (digit + U+FE0F +
// U+20E3), emoji, flags, the zero-width joiner and variation selectors emoji
// are built with, and skin tones.
const LEADING_NOISE =
  /^(?:\s|[0-9#*]\uFE0F?\u20E3|[*_~`]|\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u200D\uFE0E\uFE0F\u20E3]|[\u{1F3FB}-\u{1F3FF}])+/u;

// Formatting allowed between a prefix and its colon, e.g. "*STATUS*:".
const FMT = "[*_~`\\s]*";

const SIMPLE_RE = new RegExp(`^(${SIMPLE_PREFIXES.join("|")})${FMT}:`, "i");
const NEED_RE = new RegExp(`^NEED_INPUT${FMT}\\[\\s*(${NEED_TYPES.join("|")})\\s*\\]${FMT}:`, "i");

function stripLeadingNoise(s: string): string {
  return s.replace(LEADING_NOISE, "");
}

interface PrefixMatch {
  kind: SimplePrefix | "NEED_INPUT";
  needType?: NeedType;
  /** Text after the prefix and colon on the same line. */
  rest: string;
}

function matchPrefix(line: string): PrefixMatch | null {
  const s = stripLeadingNoise(line);
  const need = NEED_RE.exec(s);
  if (need) {
    return { kind: "NEED_INPUT", needType: need[1]!.toUpperCase() as NeedType, rest: s.slice(need[0].length) };
  }
  const simple = SIMPLE_RE.exec(s);
  if (simple) {
    return { kind: simple[1]!.toUpperCase() as SimplePrefix, rest: s.slice(simple[0].length) };
  }
  return null;
}

/** Remove formatting left right after the colon ("STATUS:* text" -> "text"). */
function cleanBody(s: string): string {
  return s.replace(/^[\s*_~`]+/, "").trim();
}

/**
 * Finds the first balanced {...} in text, honouring JSON strings and escapes.
 * Returns the substring or null.
 */
export function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let quote = "";
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === quote) inString = false;
      continue;
    }
    if (c === '"' || c === "“" || c === "”") {
      inString = true;
      quote = c === "“" ? "”" : c;
    } else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Integers of 16+ digits would lose precision as JS numbers, and DynamoDB's
 * marshaller rejects unsafe integers: turn them into strings (e.g. a 20-digit
 * application number). Digits inside a string value are left alone.
 */
function quoteLongIntegers(json: string): string {
  return json.replace(/"(?:[^"\\]|\\.)*"|(?<![\w.+\-])-?\d{16,}(?![\d.eE])/g, (m) =>
    m.startsWith('"') ? m : `"${m}"`,
  );
}

/** JSON.parse that also tries again with curly quotes straightened (WhatsApp/phone keyboards). */
function parseObject(json: string): Record<string, unknown> | null {
  for (const candidate of [json, json.replace(/[“”]/g, '"').replace(/[‘’]/g, "'")]) {
    try {
      const v: unknown = JSON.parse(quoteLongIntegers(candidate));
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

const KNOWN_CODES = new Set<string>(FAILURE_CODES);

function parseFailed(body: string): { code: string; knownCode: boolean; reason: string } {
  const m = /^(\S+)\s*([\s\S]*)$/.exec(body);
  if (!m) return { code: "UNKNOWN", knownCode: false, reason: "" };
  const token = m[1]!.replace(/[*_~`:;,.\-]+$/g, "").replace(/^[*_~`]+/, "");
  const upper = token.toUpperCase();
  if (KNOWN_CODES.has(upper)) return { code: upper, knownCode: true, reason: m[2]!.trim() };
  // A code-looking token we don't know (e.g. "PORTAL_ERROR"): keep it, flag it.
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(token)) return { code: upper, knownCode: false, reason: m[2]!.trim() };
  // No code at all ("FAILED: the site is down"): UNKNOWN, whole body is the reason.
  return { code: "UNKNOWN", knownCode: false, reason: body.trim() };
}

function toEvent(match: PrefixMatch | null, lines: string[]): ParsedEvent {
  const raw = lines.join("\n").trim();
  if (!match) return { kind: "UNTAGGED", text: raw, raw };
  const text = [cleanBody(match.rest), ...lines.slice(1)].join("\n").trim();
  switch (match.kind) {
    case "NEED_INPUT":
      return { kind: "NEED_INPUT", needType: match.needType!, text, raw };
    case "DONE": {
      const doneJson = extractFirstJsonObject(text);
      return { kind: "DONE", text, raw, doneJson, done: doneJson ? parseObject(doneJson) : null };
    }
    case "FAILED":
      return { kind: "FAILED", ...parseFailed(text), text, raw };
    default:
      return { kind: match.kind, text, raw };
  }
}

/**
 * Splits a message into events: a new event starts at every line that begins
 * with a recognised prefix; other lines belong to the event above them. Text
 * before the first prefix (or a message with no prefix) is an UNTAGGED event.
 * An empty message gives no events.
 */
export function parseInstinctMessage(message: string): ParsedEvent[] {
  const lines = message.replace(/\r\n?/g, "\n").split("\n");
  const events: ParsedEvent[] = [];
  let current: { match: PrefixMatch | null; lines: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const ev = toEvent(current.match, current.lines);
    if (ev.kind !== "UNTAGGED" || ev.text !== "") events.push(ev);
  };

  for (const line of lines) {
    const match = matchPrefix(line);
    if (match) {
      flush();
      current = { match, lines: [line] };
    } else if (current) {
      current.lines.push(line);
    } else {
      current = { match: null, lines: [line] };
    }
  }
  flush();
  return events;
}
