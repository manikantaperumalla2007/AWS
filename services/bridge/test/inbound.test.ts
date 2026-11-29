import { InboundMessageSchema, type InboundMessage } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import {
  buildInboundMessage,
  classifyIncoming,
  createInboundHandler,
  extractContent,
  isFromInstinct,
  isImageMime,
  MAX_MESSAGE_AGE_MS,
  timestampMs,
  type ClassifyContext,
  type IncomingMessage,
} from "../src/inbound.js";
import { createLog } from "../src/log.js";

const INSTINCT = "919876543210@s.whatsapp.net";
const NOW = Date.parse("2026-11-29T10:00:00.000Z");
const ctx = (over: Partial<ClassifyContext> = {}): ClassifyContext => ({
  instinctJid: INSTINCT,
  lidToPn: new Map(),
  nowMs: NOW,
  maxAgeMs: MAX_MESSAGE_AGE_MS,
  ...over,
});
const msg = (key: Partial<IncomingMessage["key"]>, message: IncomingMessage["message"] = { conversation: "hi" }) =>
  ({
    key: { remoteJid: INSTINCT, fromMe: false, id: "WAID1", ...key },
    messageTimestamp: NOW / 1000,
    message,
  }) satisfies IncomingMessage;

describe("classifyIncoming", () => {
  it("accepts a message from Instinct, with the normalized chat JID", () => {
    expect(classifyIncoming(msg({ remoteJid: "919876543210:3@s.whatsapp.net" }), ctx())).toEqual({
      accept: true,
      waMessageId: "WAID1",
      from: INSTINCT,
    });
  });

  it.each([
    [{ fromMe: true }, "from_me"],
    [{ remoteJid: "120363000000000000@g.us" }, "group"],
    [{ remoteJid: "status@broadcast" }, "status"],
    [{ remoteJid: "1234567890@broadcast" }, "broadcast"],
    [{ remoteJid: "120363000000000000@newsletter" }, "newsletter"],
    [{ remoteJid: "911111111111@s.whatsapp.net" }, "other_chat"],
    [{ id: null }, "no_id"],
  ])("skips %j as %s", (key, reason) => {
    expect(classifyIncoming(msg(key), ctx())).toEqual({ accept: false, reason });
  });

  it("skips everything while the Instinct JID is not set", () => {
    expect(classifyIncoming(msg({}), ctx({ instinctJid: null }))).toEqual({ accept: false, reason: "no_instinct_jid" });
  });

  it("skips a group message even when Instinct wrote it", () => {
    expect(
      classifyIncoming(msg({ remoteJid: "120363000000000000@g.us", senderPn: INSTINCT }), ctx()),
    ).toEqual({ accept: false, reason: "group" });
  });

  it("skips stale messages (delivered long after the bridge was offline) but keeps recent ones", () => {
    const old = { ...msg({}), messageTimestamp: (NOW - MAX_MESSAGE_AGE_MS - 1000) / 1000 };
    expect(classifyIncoming(old, ctx())).toEqual({ accept: false, reason: "stale" });
    const recent = { ...msg({}), messageTimestamp: (NOW - 60_000) / 1000 };
    expect(classifyIncoming(recent, ctx()).accept).toBe(true);
    const noTime = { ...msg({}), messageTimestamp: null };
    expect(classifyIncoming(noTime, ctx()).accept).toBe(true);
  });
});

describe("isFromInstinct", () => {
  it("matches a LID-addressed chat by senderPn", () => {
    expect(isFromInstinct({ remoteJid: "111222333444555@lid", senderPn: INSTINCT }, INSTINCT, new Map())).toBe(true);
  });
  it("matches a LID WhatsApp shared as Instinct's", () => {
    const lidToPn = new Map([["111222333444555@lid", INSTINCT]]);
    expect(isFromInstinct({ remoteJid: "111222333444555:2@lid" }, INSTINCT, lidToPn)).toBe(true);
  });
  it("matches when the configured JID is a LID", () => {
    expect(isFromInstinct({ remoteJid: INSTINCT, senderLid: "5@lid" }, "5@lid", new Map())).toBe(true);
  });
  it("does not match other people", () => {
    expect(isFromInstinct({ remoteJid: "111@lid", senderPn: "911111111111@s.whatsapp.net" }, INSTINCT, new Map())).toBe(
      false,
    );
    expect(isFromInstinct({}, INSTINCT, new Map())).toBe(false);
  });
});

describe("extractContent", () => {
  const none = { text: "", image: null, unsupported: null };
  it.each<[string, IncomingMessage["message"], ReturnType<typeof extractContent>]>([
    ["conversation", { conversation: "STATUS: opening" }, { ...none, text: "STATUS: opening" }],
    ["extended text", { extendedTextMessage: { text: "DONE: {}" } }, { ...none, text: "DONE: {}" }],
    [
      "image with caption",
      { imageMessage: { caption: "receipt", mimetype: "image/png" } },
      { text: "receipt", image: { mimeType: "image/png" }, unsupported: null },
    ],
    ["image without mimetype", { imageMessage: {} }, { text: "", image: { mimeType: "image/jpeg" }, unsupported: null }],
    [
      "image document",
      { documentMessage: { mimetype: "image/webp", caption: "form" } },
      { text: "form", image: { mimeType: "image/webp" }, unsupported: null },
    ],
    [
      "pdf document with caption",
      { documentMessage: { mimetype: "application/pdf", caption: "here" } },
      { text: "here", image: null, unsupported: "document" },
    ],
    [
      "captioned document wrapper",
      { documentWithCaptionMessage: { message: { documentMessage: { mimetype: "image/png", caption: "c" } } } },
      { text: "c", image: { mimeType: "image/png" }, unsupported: null },
    ],
    [
      "disappearing message",
      { ephemeralMessage: { message: { extendedTextMessage: { text: "STATUS: x" } } } },
      { ...none, text: "STATUS: x" },
    ],
    [
      "view once image",
      { viewOnceMessageV2: { message: { imageMessage: { mimetype: "image/jpeg" } } } },
      { text: "", image: { mimeType: "image/jpeg" }, unsupported: null },
    ],
    ["video", { videoMessage: {} }, { ...none, unsupported: "video" }],
    ["audio", { audioMessage: {} }, { ...none, unsupported: "audio" }],
    ["sticker", { stickerMessage: {} }, { ...none, unsupported: "sticker" }],
    ["nothing", {}, none],
    ["null", null, none],
  ])("%s", (_name, message, expected) => {
    expect(extractContent(message)).toEqual(expected);
  });

  it("skips an empty conversation field for the extended text", () => {
    expect(extractContent({ conversation: "", extendedTextMessage: { text: "x" } }).text).toBe("x");
  });
});

describe("small helpers", () => {
  it("isImageMime", () => {
    expect(isImageMime("image/png")).toBe(true);
    expect(isImageMime("IMAGE/JPEG")).toBe(true);
    expect(isImageMime("application/pdf")).toBe(false);
    expect(isImageMime(null)).toBe(false);
  });
  it("timestampMs handles numbers and protobuf Longs", () => {
    expect(timestampMs(1_700_000_000)).toBe(1_700_000_000_000);
    expect(timestampMs({ toNumber: () => 1_700_000_000 })).toBe(1_700_000_000_000);
    expect(timestampMs(0)).toBeNull();
    expect(timestampMs(undefined)).toBeNull();
  });
  it("buildInboundMessage validates and truncates", () => {
    const built = buildInboundMessage({
      waMessageId: "W",
      from: INSTINCT,
      receivedAt: "2026-11-29T10:00:00.000Z",
      text: "x".repeat(25_000),
      image: null,
    });
    expect(built.text).toHaveLength(20_000);
    expect(built.v).toBe(1);
    expect(() =>
      buildInboundMessage({ waMessageId: "W", from: INSTINCT, receivedAt: "t", text: "  ", image: null }),
    ).toThrow();
  });
});

function harness(opts: { instinctJid?: string | null; lastJobId?: string | null; failSends?: number; failDownloads?: number } = {}) {
  const sent: InboundMessage[] = [];
  const puts: Array<{ key: string; bytes: number; contentType: string }> = [];
  const lines: string[] = [];
  let failSends = opts.failSends ?? 0;
  let failDownloads = opts.failDownloads ?? 0;
  let ids = 0;
  const handler = createInboundHandler<IncomingMessage>({
    instinctJid: () => (opts.instinctJid === undefined ? INSTINCT : opts.instinctJid),
    download: async () => {
      if (failDownloads-- > 0) throw new Error("media gone");
      return Buffer.from("PNGDATA");
    },
    screenshots: { put: async (key, body, contentType) => void puts.push({ key, bytes: body.length, contentType }) },
    queue: {
      send: async (m) => {
        if (failSends-- > 0) throw new Error("sqs down");
        sent.push(m);
      },
    },
    lastJobId: () => (opts.lastJobId === undefined ? "J7K2Q9" : opts.lastJobId),
    newId: () => `01JABCDEFGHJKMNPQRSTVWXYZ${ids++}`,
    now: () => new Date(NOW),
    log: createLog((l) => lines.push(l)),
    sleep: async () => undefined,
  });
  return { handler, sent, puts, lines };
}

describe("createInboundHandler", () => {
  it("forwards Instinct text as InboundMessage v1 and never logs the text", async () => {
    const { handler, sent, lines } = harness();
    handler.onUpsert({ messages: [msg({ id: "A1" }, { conversation: "NEED_INPUT[CONFIRM_SUBMIT]: Name: Asha Rao" })] });
    await handler.idle();
    expect(sent).toEqual([
      {
        v: 1,
        waMessageId: "A1",
        from: INSTINCT,
        receivedAt: new Date(NOW).toISOString(),
        text: "NEED_INPUT[CONFIRM_SUBMIT]: Name: Asha Rao",
        image: null,
      },
    ]);
    expect(InboundMessageSchema.safeParse(sent[0]).success).toBe(true);
    expect(lines.join("\n")).not.toContain("Asha");
  });

  it("uploads images under the last job's folder with their content type", async () => {
    const { handler, sent, puts } = harness();
    handler.onUpsert({ messages: [msg({ id: "IMG1" }, { imageMessage: { mimetype: "image/png", caption: "DONE: {}" } })] });
    await handler.idle();
    expect(puts).toEqual([{ key: "jobs/J7K2Q9/01JABCDEFGHJKMNPQRSTVWXYZ0.png", bytes: 7, contentType: "image/png" }]);
    expect(sent[0]?.image).toEqual({ s3Key: "jobs/J7K2Q9/01JABCDEFGHJKMNPQRSTVWXYZ0.png", mimeType: "image/png" });
    expect(sent[0]?.text).toBe("DONE: {}");
  });

  it("files images under UNASSIGNED before any task was sent", async () => {
    const { handler, puts } = harness({ lastJobId: null });
    handler.onUpsert({ messages: [msg({ id: "IMG2" }, { documentMessage: { mimetype: "image/jpeg" } })] });
    await handler.idle();
    expect(puts[0]?.key).toBe("jobs/UNASSIGNED/01JABCDEFGHJKMNPQRSTVWXYZ0.jpg");
  });

  it("ignores other chats and counts them, without forwarding anything", async () => {
    const { handler, sent, lines } = harness();
    handler.onUpsert({
      messages: [
        msg({ fromMe: true }),
        msg({ remoteJid: "120363000000000000@g.us" }),
        msg({ remoteJid: "status@broadcast" }),
        msg({ remoteJid: "911111111111@s.whatsapp.net" }),
        msg({ remoteJid: "911111111112@s.whatsapp.net" }),
        msg({ id: "V1" }, { videoMessage: {} }),
        msg({ id: "E1" }, { protocolMessage: {} } as IncomingMessage["message"]),
      ],
    });
    await handler.idle();
    expect(sent).toEqual([]);
    expect(handler.takeIgnoredCounts()).toEqual({
      from_me: 1,
      group: 1,
      status: 1,
      other_chat: 2,
      unsupported_media: 1,
      no_content: 1,
    });
    expect(handler.takeIgnoredCounts()).toEqual({});
    expect(lines.join("\n")).not.toContain("911111111111");
  });

  it("forwards nothing while the Instinct JID is not set", async () => {
    const { handler, sent } = harness({ instinctJid: null });
    handler.onUpsert({ messages: [msg({})] });
    await handler.idle();
    expect(sent).toEqual([]);
    expect(handler.takeIgnoredCounts()).toEqual({ no_instinct_jid: 1 });
  });

  it("keeps WhatsApp order even when an image upload is slower than the next text", async () => {
    const { handler, sent } = harness();
    handler.onUpsert({
      messages: [msg({ id: "1" }, { imageMessage: { mimetype: "image/png" } }), msg({ id: "2" }, { conversation: "DONE: {}" })],
    });
    handler.onUpsert({ messages: [msg({ id: "3" }, { conversation: "STATUS: more" })] });
    await handler.idle();
    expect(sent.map((m) => m.waMessageId)).toEqual(["1", "2", "3"]);
  });

  it("retries SQS and drops a message already forwarded", async () => {
    const { handler, sent } = harness({ failSends: 2 });
    handler.onUpsert({ messages: [msg({ id: "R1" })] });
    handler.onUpsert({ messages: [msg({ id: "R1" })] });
    await handler.idle();
    expect(sent.map((m) => m.waMessageId)).toEqual(["R1"]);
    expect(handler.takeIgnoredCounts()).toEqual({ duplicate: 1 });
  });

  it("logs and moves on when SQS keeps failing", async () => {
    const { handler, sent, lines } = harness({ failSends: 10 });
    handler.onUpsert({ messages: [msg({ id: "F1" })] });
    await handler.idle();
    expect(sent).toEqual([]);
    expect(lines.some((l) => l.startsWith("ERROR could not forward") && l.includes("F1"))).toBe(true);
  });

  it("still forwards the caption when the image cannot be downloaded", async () => {
    const { handler, sent, puts } = harness({ failDownloads: 10 });
    handler.onUpsert({
      messages: [
        msg({ id: "C1" }, { imageMessage: { mimetype: "image/png", caption: "DONE: {}" } }),
        msg({ id: "C2" }, { imageMessage: { mimetype: "image/png" } }),
      ],
    });
    await handler.idle();
    expect(puts).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ waMessageId: "C1", text: "DONE: {}", image: null });
  });

  it("learns Instinct's LID from chats.phoneNumberShare", async () => {
    const { handler, sent } = harness();
    handler.onPhoneNumberShare({ lid: "999888777666555@lid", jid: "911111111111@s.whatsapp.net" });
    handler.onPhoneNumberShare({ lid: "111222333444555@lid", jid: INSTINCT });
    handler.onUpsert({
      messages: [msg({ id: "L1", remoteJid: "111222333444555@lid" }), msg({ id: "L2", remoteJid: "999888777666555@lid" })],
    });
    await handler.idle();
    expect(sent.map((m) => [m.waMessageId, m.from])).toEqual([["L1", "111222333444555@lid"]]);
  });
});
