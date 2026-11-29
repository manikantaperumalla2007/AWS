// Terminal formatting for the job log (watch-job.ts, chat.ts /events): one
// line per event, "HH:MM:SS  from  KIND  text", readable on a projector.
// Colours are plain ANSI codes; NO_COLOR (https://no-color.org) or a non-TTY
// output turns them off.

import type { ApiJobEvent } from "../../services/api/src/lib/api-types.js";

export const EVENT_TEXT_MAX = 200;
const META_MAX = 140;

export interface Palette {
  bold(s: string): string;
  dim(s: string): string;
  red(s: string): string;
  green(s: string): string;
  yellow(s: string): string;
  blue(s: string): string;
  magenta(s: string): string;
  cyan(s: string): string;
}

const ansi = (code: number) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;

export function makePalette(enabled: boolean): Palette {
  if (!enabled) {
    const plain = (s: string) => s;
    return { bold: plain, dim: plain, red: plain, green: plain, yellow: plain, blue: plain, magenta: plain, cyan: plain };
  }
  return {
    bold: ansi(1),
    dim: ansi(2),
    red: ansi(31),
    green: ansi(32),
    yellow: ansi(33),
    blue: ansi(34),
    magenta: ansi(35),
    cyan: ansi(36),
  };
}

export function colourEnabled(env: NodeJS.ProcessEnv = process.env, isTty = Boolean(process.stdout.isTTY)): boolean {
  return !env["NO_COLOR"] && isTty;
}

/** Local wall-clock "HH:MM:SS" (or in the given IANA zone). Unparseable input is shown as "--:--:--". */
export function formatClock(iso: string, timeZone?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    ...(timeZone ? { timeZone } : {}),
  }).format(d);
}

/** Collapses whitespace to one line and cuts to max chars (with an ellipsis). */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function metaValue(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "string") return oneLine(v, 40);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    const flat = v.every((x) => typeof x === "string" || typeof x === "number") ? v.join(",") : "";
    return flat && flat.length <= 40 ? `[${flat}]` : `[${v.length}]`;
  }
  return "{…}";
}

// Shown elsewhere on the line or too noisy for a projector.
const META_HIDDEN = new Set(["waMessageId", "original"]);

/** "needType=OTP code=SITE_DOWN flow=[LOGIN_OTP,FILL]": short values, nested objects elided. */
export function summariseMeta(meta: Record<string, unknown> | null | undefined): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(meta ?? {})) {
    if (META_HIDDEN.has(k)) continue;
    const shown = metaValue(v);
    if (shown !== null) parts.push(`${k}=${shown}`);
  }
  return oneLine(parts.join(" "), META_MAX);
}

const FROM_COLOUR: Record<string, keyof Palette> = {
  instinct: "cyan",
  router: "magenta",
  user: "green",
  system: "dim",
  job: "blue",
};

function kindColour(kind: string): keyof Palette | null {
  if (/FAILED|ERROR|LEAK_BLOCKED|TIMEOUT|ABORT|LIMIT_FORCED/.test(kind)) return "red";
  if (/^(DONE|FINAL_TO_USER|PAYMENT_HANDOFF)$/.test(kind)) return "green";
  if (/NEED_INPUT|ASK_USER|WAITING_USER|PAYMENT_READY/.test(kind)) return "yellow";
  return null;
}

/** One log line: "HH:MM:SS  from      KIND              text  meta". */
export function formatLine(
  at: string,
  from: string,
  kind: string,
  text: string,
  meta: string,
  p: Palette,
  timeZone?: string,
): string {
  const fromCol = p[FROM_COLOUR[from] ?? "bold"](from.padEnd(8));
  const kc = kindColour(kind);
  const kindCol = p.bold(kc ? p[kc](kind.padEnd(16)) : kind.padEnd(16));
  const body = oneLine(text, EVENT_TEXT_MAX);
  return `${p.dim(formatClock(at, timeZone))}  ${fromCol}  ${kindCol}  ${body}${meta ? `  ${p.dim(meta)}` : ""}`.trimEnd();
}

export function formatEventLine(e: ApiJobEvent, p: Palette, timeZone?: string): string {
  const kind = e.kind === "NEED_INPUT" && typeof e.meta["needType"] === "string" ? `NEED_INPUT[${e.meta["needType"]}]` : e.kind;
  const meta = summariseMeta(kind === e.kind ? e.meta : { ...e.meta, needType: undefined });
  return formatLine(e.at, e.from, kind, e.text, meta, p, timeZone);
}

/** Job status change line, e.g. "RUNNING -> WAITING_USER (waiting for OTP)". */
export function formatStatusChange(
  at: string,
  previous: string | null,
  job: { status: string; pending: { type: string } | null; failure: { code: string; reason: string } | null },
  p: Palette,
  timeZone?: string,
): string {
  const change = previous ? `${previous} -> ${job.status}` : job.status;
  const extra = job.pending
    ? ` (waiting for ${job.pending.type})`
    : job.failure
      ? ` (${job.failure.code}${job.failure.reason ? `: ${job.failure.reason}` : ""})`
      : "";
  return formatLine(at, "job", "STATUS", `${change}${extra}`, "", p, timeZone);
}
