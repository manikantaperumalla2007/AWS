// What Baileys and its dependencies may write to the bridge's log.
// Baileys logs whole protocol nodes and message keys even at "error"; for an
// incoming message that is the sender's JID, phone number and display name
// plus the encrypted body, whatever chat it came from. libsignal (inside
// Baileys) prints Signal sessions, private keys included, with console.info.
// So neither gets to print an object: only the text and a short error summary
// pass.

import type { SocketConfig } from "@whiskeysockets/baileys";
import { errInfo, scrub, type Log } from "./log.js";

type BaileysLogger = SocketConfig["logger"];

/** pino's level names. Baileys never logs above "error", so "fatal" and "silent" both show nothing. */
export const BAILEYS_LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal", "silent"] as const;
export type BaileysLogLevel = (typeof BAILEYS_LOG_LEVELS)[number];

const TEXT_MAX = 200;

const fieldsOf = (record: unknown): Record<string, unknown> =>
  typeof record === "object" && record !== null ? (record as Record<string, unknown>) : {};

/** The error Baileys attached to a log record (as `err`, `error` or a stack in `trace`), reduced to errInfo. */
function errorSummary(record: unknown): Record<string, unknown> | undefined {
  const fields = fieldsOf(record);
  const cause = record instanceof Error ? record : (fields.err ?? fields.error ?? fields.trace);
  if (cause instanceof Error) return errInfo(cause);
  // A stack: its first line is "<name>: <message>".
  if (typeof cause === "string") return errInfo(cause.split("\n", 1)[0]);
  return undefined;
}

/** The `logger` for makeWASocket: lines at or above `level` go to the bridge log as "baileys: <text>". */
export function createBaileysLogger(log: Log, level: BaileysLogLevel): BaileysLogger {
  const threshold = BAILEYS_LOG_LEVELS.indexOf(level);
  const at = (name: BaileysLogLevel, sink: "info" | "warn" | "error") => (record: unknown, msg?: string) => {
    if (BAILEYS_LOG_LEVELS.indexOf(name) < threshold) return;
    // Baileys passes the text as the second argument, alone, or as `msg` inside the record.
    const text = [msg, record, fieldsOf(record).msg].find((t) => typeof t === "string") ?? "(no text)";
    log[sink](`baileys: ${scrub(text).slice(0, TEXT_MAX)}`, errorSummary(record));
  };
  const logger: BaileysLogger = {
    level,
    // Child bindings (class, msgId) are dropped with everything else.
    child: () => logger,
    trace: at("trace", "info"),
    debug: at("debug", "info"),
    info: at("info", "info"),
    warn: at("warn", "warn"),
    error: at("error", "error"),
  };
  return logger;
}

const CONSOLE_METHODS = ["log", "debug", "info", "warn", "error"] as const;

/**
 * Replaces console.* for the whole process (the bridge itself writes through
 * Log): each call is reduced to its leading text, so objects passed after it,
 * such as libsignal's "Closing session:" + the session, are never printed.
 */
export function quietConsole(log: Log, target: Pick<Console, (typeof CONSOLE_METHODS)[number]> = console): void {
  for (const method of CONSOLE_METHODS) {
    const sink = method === "warn" || method === "error" ? "warn" : "info";
    target[method] = (first?: unknown) => {
      if (typeof first === "string") log[sink](`console.${method}: ${scrub(first).slice(0, TEXT_MAX)}`);
    };
  }
}
