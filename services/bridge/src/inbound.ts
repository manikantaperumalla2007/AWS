// Inbound: WhatsApp (Instinct's chat only) -> S3 (images) + govagent-inbound.fifo.
// Everything else (own messages, groups, statuses, newsletters, other people)
// is dropped and only counted. Message text is never logged: Instinct's
// replies can repeat the user's details (e.g. NEED_INPUT[CONFIRM_SUBMIT]).

import { InboundMessageSchema, screenshotKey, type InboundMessage } from "@govagent/shared";
import { jidNormalizedUser } from "@whiskeysockets/baileys";
import { errInfo, mask, type Log } from "./log.js";

/** The parts of a Baileys proto.IMessage the bridge reads (structural, so tests can use plain objects). */
export interface MessageContent {
  conversation?: string | null;
  extendedTextMessage?: { text?: string | null } | null;
  imageMessage?: { caption?: string | null; mimetype?: string | null } | null;
  documentMessage?: { caption?: string | null; mimetype?: string | null } | null;
  videoMessage?: object | null;
  audioMessage?: object | null;
  stickerMessage?: object | null;
  ephemeralMessage?: { message?: MessageContent | null } | null;
  viewOnceMessage?: { message?: MessageContent | null } | null;
  viewOnceMessageV2?: { message?: MessageContent | null } | null;
  viewOnceMessageV2Extension?: { message?: MessageContent | null } | null;
  documentWithCaptionMessage?: { message?: MessageContent | null } | null;
}

/** The parts of a Baileys WAMessage the bridge reads. */
export interface IncomingMessage {
  key: {
    remoteJid?: string | null;
    fromMe?: boolean | null;
    id?: string | null;
    /** Set by WhatsApp when the chat is addressed by LID: the sender's phone-number JID. */
    senderPn?: string | null;
    senderLid?: string | null;
  };
  /** Seconds since the epoch (a protobuf Long in some code paths). */
  messageTimestamp?: number | { toNumber(): number } | null;
  message?: MessageContent | null;
}

export interface ScreenshotStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
}

export interface InboundQueue {
  send(message: InboundMessage): Promise<void>;
}

/** Instinct messages older than this are not forwarded: their job has long timed out (sweeper: 10-15 min). */
export const MAX_MESSAGE_AGE_MS = 15 * 60_000;

/** InboundMessageSchema's text limit. */
const INBOUND_TEXT_MAX = 20_000;

export type SkipReason =
  | "from_me"
  | "group"
  | "status"
  | "broadcast"
  | "newsletter"
  | "no_instinct_jid"
  | "other_chat"
  | "no_id"
  | "stale";

export type Classified = { accept: true; waMessageId: string; from: string } | { accept: false; reason: SkipReason };

export interface ClassifyContext {
  instinctJid: string | null;
  /** LID -> phone JID pairs WhatsApp shared with us (chats.phoneNumberShare). */
  lidToPn: ReadonlyMap<string, string>;
  nowMs: number;
  maxAgeMs: number;
}

/** Decides whether a WhatsApp message is one Instinct sent us that should be forwarded. */
export function classifyIncoming(msg: IncomingMessage, ctx: ClassifyContext): Classified {
  const { key } = msg;
  const remote = key.remoteJid ?? "";
  const skip = (reason: SkipReason): Classified => ({ accept: false, reason });
  if (key.fromMe) return skip("from_me");
  if (remote.endsWith("@g.us")) return skip("group");
  if (remote === "status@broadcast") return skip("status");
  if (remote.endsWith("@broadcast")) return skip("broadcast");
  if (remote.endsWith("@newsletter")) return skip("newsletter");
  if (!ctx.instinctJid) return skip("no_instinct_jid");
  if (!isFromInstinct(key, ctx.instinctJid, ctx.lidToPn)) return skip("other_chat");
  if (!key.id) return skip("no_id");
  const sentAt = timestampMs(msg.messageTimestamp);
  if (sentAt !== null && ctx.nowMs - sentAt > ctx.maxAgeMs) return skip("stale");
  return { accept: true, waMessageId: key.id, from: jidNormalizedUser(remote) };
}

/**
 * True if the 1:1 chat is Instinct's. WhatsApp may address a chat by phone JID
 * or by LID (then senderPn carries the phone JID), so all are compared after
 * jidNormalizedUser (drops device suffixes, c.us -> s.whatsapp.net).
 */
export function isFromInstinct(
  key: IncomingMessage["key"],
  instinctJid: string,
  lidToPn: ReadonlyMap<string, string>,
): boolean {
  for (const raw of [key.remoteJid, key.senderPn, key.senderLid]) {
    if (!raw) continue;
    const jid = jidNormalizedUser(raw);
    if (jid !== "" && (jid === instinctJid || lidToPn.get(jid) === instinctJid)) return true;
  }
  return false;
}

export function timestampMs(ts: IncomingMessage["messageTimestamp"]): number | null {
  const seconds = typeof ts === "number" ? ts : ts && typeof ts.toNumber === "function" ? ts.toNumber() : null;
  return seconds && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

export interface ExtractedContent {
  text: string;
  image: { mimeType: string } | null;
  /** Media type that is not forwarded (video, audio, sticker, non-image document). */
  unsupported: string | null;
}

/** Text from conversation / extendedTextMessage / image or document caption; images from imageMessage or an image/* document. */
export function extractContent(message: MessageContent | null | undefined): ExtractedContent {
  const m = unwrap(message);
  if (!m) return { text: "", image: null, unsupported: null };
  const text =
    m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.documentMessage?.caption || "";
  let image: ExtractedContent["image"] = null;
  if (m.imageMessage) image = { mimeType: m.imageMessage.mimetype || "image/jpeg" };
  else if (m.documentMessage && isImageMime(m.documentMessage.mimetype)) {
    image = { mimeType: m.documentMessage.mimetype as string };
  }
  const unsupported = image
    ? null
    : m.documentMessage
      ? "document"
      : m.videoMessage
        ? "video"
        : m.audioMessage
          ? "audio"
          : m.stickerMessage
            ? "sticker"
            : null;
  return { text, image, unsupported };
}

export function isImageMime(mimeType: string | null | undefined): boolean {
  return /^image\//i.test(mimeType ?? "");
}

/** Disappearing, view-once and captioned-document wrappers hold the real message inside (like Baileys' normalizeMessageContent). */
function unwrap(message: MessageContent | null | undefined): MessageContent | null {
  let m = message ?? null;
  for (let i = 0; m && i < 5; i++) {
    const inner =
      m.ephemeralMessage ??
      m.viewOnceMessage ??
      m.viewOnceMessageV2 ??
      m.viewOnceMessageV2Extension ??
      m.documentWithCaptionMessage;
    if (!inner) break;
    m = inner.message ?? null;
  }
  return m;
}

/** Builds and validates the SQS body (InboundMessage v1). Throws if it would be invalid. */
export function buildInboundMessage(input: {
  waMessageId: string;
  from: string;
  receivedAt: string;
  text: string;
  image: InboundMessage["image"];
}): InboundMessage {
  return InboundMessageSchema.parse({ v: 1, ...input, text: input.text.slice(0, INBOUND_TEXT_MAX) });
}

export interface InboundDeps<M extends IncomingMessage> {
  instinctJid: () => string | null;
  download: (msg: M) => Promise<Buffer>;
  screenshots: ScreenshotStore;
  queue: InboundQueue;
  /** Job id of the last message sent to Instinct, or null. */
  lastJobId: () => string | null;
  newId: () => string;
  now: () => Date;
  log: Log;
  /** Backoff between retries of S3/SQS/download calls. */
  sleep: (ms: number) => Promise<void>;
  maxAgeMs?: number;
}

export interface InboundHandler<M extends IncomingMessage> {
  /** messages.upsert. Both "notify" (live) and "append" (delivered after the bridge was offline) are handled, in order. */
  onUpsert(upsert: { messages: M[] }): void;
  /** chats.phoneNumberShare: remembers Instinct's LID. */
  onPhoneNumberShare(share: { lid: string; jid: string }): void;
  /** Ignored-message counts since the last call. */
  takeIgnoredCounts(): Record<string, number>;
  /** Resolves when every message received so far has been handled. */
  idle(): Promise<void>;
}

const RECENT_IDS = 500;
const ATTEMPTS = 3;

export function createInboundHandler<M extends IncomingMessage>(deps: InboundDeps<M>): InboundHandler<M> {
  const { log } = deps;
  const lidToPn = new Map<string, string>();
  const ignored = new Map<string, number>();
  const recent = new Set<string>();
  let chain: Promise<void> = Promise.resolve();

  const count = (reason: string) => ignored.set(reason, (ignored.get(reason) ?? 0) + 1);
  const remember = (id: string) => {
    recent.add(id);
    if (recent.size > RECENT_IDS) recent.delete(recent.values().next().value as string);
  };
  const withRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt >= ATTEMPTS) throw err;
        await deps.sleep(1000 * 2 ** (attempt - 1));
      }
    }
  };

  const storeImage = async (msg: M, waMessageId: string, mimeType: string): Promise<InboundMessage["image"]> => {
    try {
      const body = await withRetry(() => deps.download(msg));
      const s3Key = screenshotKey(deps.lastJobId() ?? "UNASSIGNED", deps.newId(), mimeType);
      await withRetry(() => deps.screenshots.put(s3Key, body, mimeType));
      log.info("screenshot stored", { waMessageId, s3Key, bytes: body.length });
      return { s3Key, mimeType };
    } catch (err) {
      log.error("could not store an image from Instinct", { waMessageId, ...errInfo(err) });
      return null;
    }
  };

  const handle = async (msg: M) => {
    const now = deps.now();
    const decision = classifyIncoming(msg, {
      instinctJid: deps.instinctJid(),
      lidToPn,
      nowMs: now.getTime(),
      maxAgeMs: deps.maxAgeMs ?? MAX_MESSAGE_AGE_MS,
    });
    if (!decision.accept) {
      count(decision.reason);
      return;
    }
    const { waMessageId, from } = decision;
    if (recent.has(waMessageId)) {
      count("duplicate");
      return;
    }
    const content = extractContent(msg.message);
    if (!content.image && content.text.trim() === "") {
      count(content.unsupported ? "unsupported_media" : "no_content");
      if (content.unsupported) {
        log.warn("Instinct sent media that is not forwarded (only text and images are)", {
          waMessageId,
          media: content.unsupported,
        });
      }
      return;
    }

    const image = content.image ? await storeImage(msg, waMessageId, content.image.mimeType) : null;
    if (!image && content.text.trim() === "") return;

    try {
      const sentAt = timestampMs(msg.messageTimestamp);
      const inbound = buildInboundMessage({
        waMessageId,
        from,
        receivedAt: new Date(sentAt ?? now.getTime()).toISOString(),
        text: content.text,
        image,
      });
      await withRetry(() => deps.queue.send(inbound));
      remember(waMessageId);
      log.info("forwarded from Instinct", { waMessageId, chars: inbound.text.length, image: image?.s3Key ?? null });
    } catch (err) {
      log.error("could not forward a message from Instinct", { waMessageId, ...errInfo(err) });
    }
  };

  return {
    onUpsert({ messages }) {
      for (const msg of messages) {
        chain = chain.then(() => handle(msg)).catch((err: unknown) => log.error("inbound handler error", errInfo(err)));
      }
    },
    onPhoneNumberShare({ lid, jid }) {
      const pn = jidNormalizedUser(jid);
      const normalizedLid = jidNormalizedUser(lid);
      if (pn && normalizedLid && pn === deps.instinctJid()) {
        lidToPn.set(normalizedLid, pn);
        log.info("learned Instinct's LID", { lid: mask(normalizedLid) });
      }
    },
    takeIgnoredCounts() {
      const counts = Object.fromEntries(ignored);
      ignored.clear();
      return counts;
    },
    idle: () => chain,
  };
}
