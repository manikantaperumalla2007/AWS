// Outbound: govagent-outbound.fifo -> WhatsApp -> Instinct.
// One message at a time, at least minGapMs between sends, and the SQS message
// is deleted only after the send succeeded (Baileys wrote it to the WhatsApp
// connection; it does not wait for a delivery receipt). On failure it stays in
// the queue and comes back after the 60 s visibility timeout (FIFO keeps the
// order). The text holds profile values (PRD Section 7): it is never logged.

import { LIMITS, OutboundMessageSchema, type OutboundMessage } from "@govagent/shared";
import { errInfo, type Log } from "./log.js";

export interface ReceivedMessage {
  messageId: string;
  body: string;
  receiptHandle: string;
}

export interface OutboundQueue {
  /** Long-polls for at most one message; null when none arrived. */
  receive(signal?: AbortSignal): Promise<ReceivedMessage | null>;
  remove(receiptHandle: string): Promise<void>;
}

export interface TextSender {
  isConnected(): boolean;
  sendText(jid: string, text: string): Promise<void>;
}

export interface Clock {
  now(): number;
  /** Resolves after ms, or early (without error) when signal aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export const systemClock: Clock = { now: () => Date.now(), sleep: abortableSleep };

/** Keeps sends at least minGapMs apart. Failed attempts count too: they may still have reached WhatsApp. */
interface Pacer {
  wait(signal?: AbortSignal): Promise<void>;
  markSent(): void;
}

export function createPacer(minGapMs: number, clock: Clock): Pacer {
  let lastSendAt: number | null = null;
  return {
    async wait(signal) {
      if (lastSendAt === null) return;
      const remaining = lastSendAt + minGapMs - clock.now();
      if (remaining > 0) await clock.sleep(remaining, signal);
    },
    markSent() {
      lastSendAt = clock.now();
    },
  };
}

type ParsedOutbound = { ok: true; message: OutboundMessage } | { ok: false; problems: string[] };

/** Validates an SQS body. Problems name fields and issue codes only, never the values. */
export function parseOutbound(body: string): ParsedOutbound {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    // The JSON.parse message quotes part of the body, so it is not passed on.
    return { ok: false, problems: ["body is not valid JSON"] };
  }
  const result = OutboundMessageSchema.safeParse(json);
  if (!result.success) {
    return { ok: false, problems: result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.code}`) };
  }
  return { ok: true, message: result.data };
}

type NotReadyReason = "whatsapp_disconnected" | "instinct_jid_not_set";

function notReadyReason(wa: TextSender, instinctJid: string | null): NotReadyReason | null {
  if (!wa.isConnected()) return "whatsapp_disconnected";
  if (!instinctJid) return "instinct_jid_not_set";
  return null;
}

export interface OutboundDeps {
  queue: OutboundQueue;
  wa: TextSender;
  instinctJid: () => string | null;
  pacer: Pacer;
  /** Called with the jobId after each successful send (screenshots are filed under it). */
  onSent: (jobId: string) => void;
  log: Log;
  clock: Clock;
  /** Jobs whose messages were dropped as stale: their later messages (the STOP) are dropped too. */
  staleJobs?: Set<string>;
}

/**
 * A message older than this belongs to a job the backend has already ended: it times a
 * job out after this long without a word from Instinct, and nothing from Instinct can
 * arrive while its messages sit in the queue (e.g. WhatsApp was down). Sending it late
 * would start a dead job on Instinct (seen 2026-12-01 after a 6-hour WhatsApp outage).
 */
export const STALE_AFTER_MS = LIMITS.instinctSilenceMs;
const defaultStaleJobs = new Set<string>();

/** Pause between checks while WhatsApp is down or the Instinct JID is unknown. */
const IDLE_WAIT_MS = 2000;
/** Pause after an unexpected SQS error. */
const ERROR_WAIT_MS = 5000;

type OutboundOutcome = "not_ready" | "empty" | "invalid" | "stale" | "sent" | "send_failed";

/** One receive -> validate -> send -> delete cycle. */
export async function processNextOutbound(deps: OutboundDeps, signal?: AbortSignal): Promise<OutboundOutcome> {
  const { log } = deps;
  // Do not even receive while we cannot send: the message stays visible in the queue.
  if (notReadyReason(deps.wa, deps.instinctJid())) return "not_ready";

  const received = await deps.queue.receive(signal);
  if (!received) return "empty";

  const parsed = parseOutbound(received.body);
  if (!parsed.ok) {
    log.error("invalid outbound message; deleting it", { sqsMessageId: received.messageId, problems: parsed.problems });
    await deps.queue.remove(received.receiptHandle);
    return "invalid";
  }
  const { jobId, kind, text, createdAt } = parsed.message;

  const staleJobs = deps.staleJobs ?? defaultStaleJobs;
  const ageMs = deps.clock.now() - Date.parse(createdAt);
  if (staleJobs.has(jobId) || ageMs > STALE_AFTER_MS) {
    if (staleJobs.size >= 1000) staleJobs.clear();
    staleJobs.add(jobId);
    log.warn("dropped a stale message: its job already timed out on the backend", {
      jobId,
      kind,
      ageMin: Math.round(ageMs / 60_000),
    });
    await deps.queue.remove(received.receiptHandle);
    return "stale";
  }

  await deps.pacer.wait(signal);
  const jid = deps.instinctJid();
  const reason = notReadyReason(deps.wa, jid);
  if (reason || !jid || signal?.aborted) {
    log.warn("not sending now; the message returns to the queue after its visibility timeout", {
      jobId,
      kind,
      reason: reason ?? "shutting_down",
    });
    return "not_ready";
  }

  try {
    await deps.wa.sendText(jid, text);
  } catch (err) {
    log.warn("WhatsApp send failed; the message will be retried after its visibility timeout", {
      jobId,
      kind,
      ...errInfo(err),
    });
    return "send_failed";
  } finally {
    deps.pacer.markSent();
  }

  deps.onSent(jobId);
  try {
    await deps.queue.remove(received.receiptHandle);
  } catch (err) {
    log.error("sent, but could not delete the SQS message: Instinct may receive it twice", {
      jobId,
      kind,
      ...errInfo(err),
    });
  }
  log.info("sent to Instinct", { jobId, kind, chars: text.length });
  return "sent";
}

/** Runs until signal aborts. Never throws. */
export async function runOutboundLoop(deps: OutboundDeps, signal: AbortSignal): Promise<void> {
  const { log, clock } = deps;
  let paused: NotReadyReason | null = null;
  while (!signal.aborted) {
    const reason = notReadyReason(deps.wa, deps.instinctJid());
    if (reason !== paused) {
      if (reason) log.warn("outbound paused", { reason });
      else log.info("outbound running");
      paused = reason;
    }
    if (reason) {
      await clock.sleep(IDLE_WAIT_MS, signal);
      continue;
    }
    try {
      await processNextOutbound(deps, signal);
    } catch (err) {
      if (signal.aborted) break;
      log.error("outbound queue error", errInfo(err));
      await clock.sleep(ERROR_WAIT_MS, signal);
    }
  }
}
