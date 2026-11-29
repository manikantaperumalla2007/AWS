// Pure-ish helpers behind scripts/chat.ts: the session file, keeping the API
// profile in sync with .env.local, REPL command parsing, message printing and
// the non-interactive wait loop. Kept apart from the REPL so they can be tested.

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { TERMINAL_JOB_STATUSES, type JobStatus } from "@govagent/shared";
import type { ApiMessage } from "../../services/api/src/lib/api-types.js";
import type { Palette } from "./format.js";

// ---------------------------------------------------------------------------
// Session file (.govagent-session.json, must stay out of git)
// ---------------------------------------------------------------------------

export interface ChatSession {
  /** API the ids belong to: a session for another deployment is not reused. */
  apiUrl: string;
  userId: string;
  conversationId: string;
  /** Last message sk printed; replies that arrive between runs are shown on the next run. */
  cursor: string | null;
  /** Latest job id seen on a message, for /job and /events. */
  lastJobId: string | null;
  /** sha256 of the env-file profile last sent, to notice edits to .env.local (no values stored). */
  profileHash: string;
  /** Field names last sent from the env file, so fields deleted from it are removed too. */
  profileFields: string[];
}

export async function loadSession(path: string): Promise<ChatSession | null> {
  try {
    const s = JSON.parse(await readFile(path, "utf8")) as Partial<ChatSession>;
    if (typeof s.apiUrl !== "string" || typeof s.userId !== "string" || typeof s.conversationId !== "string") return null;
    return {
      apiUrl: s.apiUrl,
      userId: s.userId,
      conversationId: s.conversationId,
      cursor: typeof s.cursor === "string" ? s.cursor : null,
      lastJobId: typeof s.lastJobId === "string" ? s.lastJobId : null,
      profileHash: typeof s.profileHash === "string" ? s.profileHash : "",
      profileFields: Array.isArray(s.profileFields) ? s.profileFields.filter((f) => typeof f === "string") : [],
    };
  } catch {
    return null; // missing or unreadable: start a new session
  }
}

export async function saveSession(path: string, session: ChatSession): Promise<void> {
  await writeFile(path, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
}

export function profileHash(profile: Record<string, string>): string {
  const sorted = Object.keys(profile)
    .sort()
    .map((k) => [k, profile[k]]);
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

/** PUT body that makes the stored profile match the env file: set every field, remove ones deleted since last time. */
export function profileSyncPatch(previousFields: string[], profile: Record<string, string>): Record<string, string | null> {
  const patch: Record<string, string | null> = { ...profile };
  for (const f of previousFields) if (!(f in profile)) patch[f] = null;
  return patch;
}

// ---------------------------------------------------------------------------
// REPL commands
// ---------------------------------------------------------------------------

type ChatCommand =
  | { type: "say"; text: string }
  | { type: "set"; field: string; value: string }
  | { type: "unset"; field: string }
  | { type: "job" }
  | { type: "events" }
  | { type: "new" }
  | { type: "help" }
  | { type: "quit" }
  | { type: "empty" }
  | { type: "invalid"; message: string };

export const CHAT_HELP = [
  "Type a message to send it. Commands:",
  "  /set <field> <value>  save a profile field (e.g. /set consumer_number 1234567890)",
  "  /unset <field>        remove a profile field",
  "  /job                  status of the latest job in this conversation",
  "  /events               job log of the latest job",
  "  /new                  start a new conversation",
  "  /help                 this help",
  "  /quit                 exit",
].join("\n");

export function parseCommand(line: string): ChatCommand {
  const text = line.trim();
  if (text === "") return { type: "empty" };
  if (!text.startsWith("/")) return { type: "say", text };
  const [cmd = "", ...rest] = text.split(/\s+/);
  const arg = text.slice(cmd.length).trim();
  switch (cmd.toLowerCase()) {
    case "/set": {
      const [field, ...value] = rest;
      if (!field || value.length === 0) return { type: "invalid", message: "Usage: /set <field> <value>" };
      return { type: "set", field, value: arg.slice(field.length).trim() };
    }
    case "/unset":
      return rest.length === 1 ? { type: "unset", field: rest[0]! } : { type: "invalid", message: "Usage: /unset <field>" };
    case "/job":
      return { type: "job" };
    case "/events":
      return { type: "events" };
    case "/new":
      return { type: "new" };
    case "/help":
    case "/?":
      return { type: "help" };
    case "/quit":
    case "/exit":
    case "/q":
      return { type: "quit" };
    default:
      return { type: "invalid", message: `Unknown command ${cmd}. Type /help.` };
  }
}

// ---------------------------------------------------------------------------
// Printing and waiting
// ---------------------------------------------------------------------------

/** An assistant message with its job id and screenshot links, continuation lines indented. */
export function formatAssistantMessage(m: ApiMessage, p: Palette): string {
  const label = p.bold(p.cyan(`assistant${m.jobId ? ` [${m.jobId}]` : ""}>`));
  const body = m.text.replace(/\n/g, "\n  ");
  const shots = m.attachments.map((a) => `\n  ${p.dim("screenshot:")} ${a.url}`).join("");
  return `${label} ${body}${shots}`;
}

export interface WaitOptions {
  /** Give up after this long. */
  waitMs: number;
  /** Stop early once a reply has arrived and nothing new came for this long. */
  quietMs: number;
  pollMs: number;
  /**
   * Called after each poll. When given, the quiet rule applies only while it returns
   * true, counting from when it first did: a job's replies come in bursts with long
   * silent gaps (LLM calls, the website agent's own pace), so silence alone does not
   * mean the answer is complete.
   */
  settled?: () => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Calls poll() (which prints new replies and returns how many) every pollMs
 * until a reply has arrived (and, with `settled`, the conversation has settled)
 * and quietMs passed with nothing new, or waitMs is up. Returns the number of
 * replies seen.
 */
export async function waitForReplies(poll: () => Promise<number>, opts: WaitOptions): Promise<number> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => delay(ms));
  const start = now();
  let total = 0;
  let lastNewAt: number | null = null;
  let settledAt: number | null = null;
  for (;;) {
    await sleep(opts.pollMs);
    const n = await poll();
    const t = now();
    if (n > 0) {
      total += n;
      lastNewAt = t;
    }
    let quietFrom = lastNewAt;
    if (opts.settled) {
      settledAt = (await opts.settled()) ? (settledAt ?? t) : null;
      // From when it settled, too: a job is marked ended just before its final message is saved.
      quietFrom = settledAt === null ? null : Math.max(settledAt, lastNewAt ?? settledAt);
    }
    if (quietFrom !== null && t - quietFrom >= opts.quietMs) return total;
    if (t - start >= opts.waitMs) return total;
  }
}

/** Job states after which nothing more comes until the user writes again. */
const SETTLED_JOB_STATUSES: readonly JobStatus[] = [...TERMINAL_JOB_STATUSES, "WAITING_USER"];

/**
 * --say: whether the answer to the message whose sort key is `sentSk` is complete.
 * Needs an assistant reply newer than that message (sort keys order by time) and the
 * conversation's latest job, if it has one, ended or waiting for the user. The job is
 * only looked up once there is such a reply.
 */
export async function replySettled(
  sentSk: string,
  lastReplySk: string | null,
  latestJobId: string | null,
  jobStatus: (jobId: string) => Promise<JobStatus>,
): Promise<boolean> {
  if (lastReplySk === null || lastReplySk <= sentSk) return false;
  if (latestJobId === null) return true;
  return SETTLED_JOB_STATUSES.includes(await jobStatus(latestJobId));
}
