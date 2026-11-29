// Plain one-line logs for journald (it adds the timestamp). Privacy rule
// (PRD Section 7): never pass message text, phone numbers or profile values in
// `data`; log ids, kinds and lengths instead.

export interface Log {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export function createLog(write: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): Log {
  const emit = (level: string, message: string, data?: Record<string, unknown>) =>
    write(`${level} ${message}${data && Object.keys(data).length > 0 ? ` ${JSON.stringify(data)}` : ""}`);
  return {
    info: (message, data) => emit("INFO", message, data),
    warn: (message, data) => emit("WARN", message, data),
    error: (message, data) => emit("ERROR", message, data),
  };
}

const JID = /[\w.:-]*@(?:s\.whatsapp\.net|c\.us|lid|g\.us|broadcast|newsletter)\b/g;
const LONG_NUMBER = /\d{7,}/g;

/**
 * Hides WhatsApp JIDs and long numbers (phone numbers, LIDs) in text the bridge
 * did not write itself, such as error messages from Baileys: they can name
 * people in other chats.
 */
export function scrub(text: string): string {
  return text.replace(JID, "[jid]").replace(LONG_NUMBER, "[number]");
}

/** Name, code and message of an error, without the error object (which may carry request bodies or a WhatsApp node). */
export function errInfo(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const info: Record<string, unknown> = { error: err.name, message: scrub(err.message).slice(0, 300) };
    const status = (err as { output?: { statusCode?: unknown } }).output?.statusCode;
    if (typeof status === "number") info.status = status;
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") info.code = code;
    return info;
  }
  return { error: scrub(String(err)).slice(0, 300) };
}

/** errInfo plus the top stack frames (code locations only), for the one line logged before a crash. */
export function crashInfo(err: unknown): Record<string, unknown> {
  const stack = err instanceof Error && err.stack ? err.stack.split("\n") : [];
  const frames = stack.map((line) => scrub(line.trim())).filter((line) => line.startsWith("at "));
  return { ...errInfo(err), stack: frames.slice(0, 5) };
}

/** Shows only the last 4 digits of a phone number or JID ("…4821@s.whatsapp.net"); a device suffix (":12") is dropped. */
export function mask(value: string): string {
  const at = value.indexOf("@");
  const user = (at >= 0 ? value.slice(0, at) : value).replace(/:\d+$/, "");
  const server = at >= 0 ? value.slice(at) : "";
  return `…${user.slice(-4)}${server}`;
}
