import { decryptMessageNode } from "@whiskeysockets/baileys";
import { describe, expect, it } from "vitest";
import { BAILEYS_LOG_LEVELS, createBaileysLogger, quietConsole, type BaileysLogLevel } from "../src/baileys-log.js";
import { createLog } from "../src/log.js";

// A message from some other contact, as WhatsApp delivers it: LID address, phone number, display name, ciphertext.
const OTHER_LID = "123456789012345@lid";
const OTHER_PHONE = "919811111111@s.whatsapp.net";
const OTHER_NAME = "Some Business";
const node = {
  tag: "message",
  attrs: { from: OTHER_LID, id: "3EB0AAAA", notify: OTHER_NAME, sender_pn: OTHER_PHONE, t: "1764436620", type: "text" },
  content: [{ tag: "enc", attrs: { v: "2", type: "pkmsg" }, content: Buffer.from("ciphertext-bytes") }],
};

function setup(level: BaileysLogLevel = "warn") {
  const lines: string[] = [];
  return { lines, logger: createBaileysLogger(createLog((l) => lines.push(l)), level) };
}

const expectNothingAboutTheContact = (lines: string[]) => {
  const all = lines.join("\n");
  for (const secret of ["123456789012345", "919811111111", OTHER_NAME, "@lid", "ciphertext", "3EB0AAAA", "Buffer"]) {
    expect(all).not.toContain(secret);
  }
};

describe("createBaileysLogger", () => {
  it("logs Baileys' 'error in handling message' as text and error summary, without the message node", () => {
    const { logger, lines } = setup();
    logger.error({ error: new Error("Bad MAC"), node }, "error in handling message");
    expect(lines).toEqual(['ERROR baileys: error in handling message {"error":"Error","message":"Bad MAC"}']);
    expectNothingAboutTheContact(lines);
  });

  it("drops message keys, attrs and any other field of the record", () => {
    const { logger, lines } = setup();
    const key = { remoteJid: OTHER_LID, senderPn: OTHER_PHONE, id: "3EB0AAAA", fromMe: false };
    logger.error({ key, err: new Error("No session record") }, "failed to decrypt message");
    logger.warn({ attrs: node.attrs }, "received error in ack");
    logger.error({ tag: "presence", attrs: node.attrs, content: node.content }, "recv invalid presence node");
    expect(lines).toEqual([
      'ERROR baileys: failed to decrypt message {"error":"Error","message":"No session record"}',
      "WARN baileys: received error in ack",
      "ERROR baileys: recv invalid presence node",
    ]);
    expectNothingAboutTheContact(lines);
  });

  it("keeps real Baileys quiet about the sender when a message cannot be decrypted", async () => {
    const { logger, lines } = setup();
    const repository = {
      decryptMessage: async ({ jid }: { jid: string }) => {
        throw new Error(`No session found to decrypt message from ${jid}`);
      },
    } as unknown as Parameters<typeof decryptMessageNode>[3];
    const { fullMessage, decrypt } = decryptMessageNode(node, "919800000000:5@s.whatsapp.net", "", repository, logger);
    await decrypt();
    expect(fullMessage.key.remoteJid).toBe(OTHER_LID);
    expect(lines).toEqual([
      'ERROR baileys: failed to decrypt message {"error":"Error","message":"No session found to decrypt message from [jid]"}',
    ]);
    expectNothingAboutTheContact(lines);
  });

  it("summarizes the error whether it is err, error, a stack in trace, or the record itself", () => {
    const { logger, lines } = setup();
    const boom = Object.assign(new Error("Connection Closed"), { output: { statusCode: 428 }, data: node });
    logger.error({ err: boom }, "unexpected error in 'handling message'");
    logger.error({ trace: "TypeError: x is not a function\n    at send (file:///opt/bridge.mjs:1:2)" }, "error in sending keep alive");
    logger.error(new RangeError("index out of range"));
    expect(lines).toEqual([
      `ERROR baileys: unexpected error in 'handling message' {"error":"Error","message":"Connection Closed","status":428}`,
      'ERROR baileys: error in sending keep alive {"error":"TypeError: x is not a function"}',
      'ERROR baileys: (no text) {"error":"RangeError","message":"index out of range"}',
    ]);
    expectNothingAboutTheContact(lines);
  });

  it("hides JIDs and long numbers in the text and in error messages", () => {
    const { logger, lines } = setup("debug");
    logger.debug({ msgId: "X" }, `sending newsletter message to 120363000000000000@newsletter`);
    logger.warn({ err: new Error(`no session for ${OTHER_PHONE} (device 919811111111:7@s.whatsapp.net)`) }, "send failed");
    expect(lines).toEqual([
      "INFO baileys: sending newsletter message to [jid]",
      'WARN baileys: send failed {"error":"Error","message":"no session for [jid] (device [jid])"}',
    ]);
  });

  it("takes the text from the second argument, a lone string, or msg inside the record", () => {
    const { logger, lines } = setup("trace");
    logger.warn("keep alive called when WS not open");
    logger.trace({ xml: `<message from="${OTHER_LID}"/>`, msg: "recv xml" });
    logger.info({ node });
    expect(lines).toEqual([
      "WARN baileys: keep alive called when WS not open",
      "INFO baileys: recv xml",
      "INFO baileys: (no text)",
    ]);
  });

  it("shows only lines at or above its level", () => {
    const emitted = (level: BaileysLogLevel) => {
      const { logger, lines } = setup(level);
      logger.trace({}, "t");
      logger.debug({}, "d");
      logger.info({}, "i");
      logger.warn({}, "w");
      logger.error({}, "e");
      return lines.map((l) => l.slice(-1)).join("");
    };
    expect(BAILEYS_LOG_LEVELS.map(emitted)).toEqual(["tdiwe", "diwe", "iwe", "we", "e", "", ""]);
  });

  it("reports its level to Baileys and gives child loggers the same rules", () => {
    const { logger, lines } = setup("warn");
    expect(logger.level).toBe("warn");
    const child = logger.child({ class: "ns", jid: OTHER_PHONE });
    expect(child.level).toBe("warn");
    child.info({ node }, "hidden at warn");
    child.error({ node }, "stream errored out");
    expect(lines).toEqual(["ERROR baileys: stream errored out"]);
  });
});

describe("quietConsole", () => {
  it("keeps the leading text of a console call and never prints the objects after it", () => {
    const lines: string[] = [];
    const target = { ...console };
    quietConsole(createLog((l) => lines.push(l)), target);
    const session = { currentRatchet: { ephemeralKeyPair: { privKey: Buffer.alloc(32, 7) } }, registrationId: 1234 };
    target.info("Closing session:", session);
    target.error("Session error:Error: Bad MAC", "Error: Bad MAC\n    at verifyMAC");
    target.warn(`Unhandled bucket type (for naming): ${OTHER_PHONE}`, session);
    target.log(session);
    target.debug("%o", session);
    expect(lines).toEqual([
      "INFO console.info: Closing session:",
      "WARN console.error: Session error:Error: Bad MAC",
      "WARN console.warn: Unhandled bucket type (for naming): [jid]",
      "INFO console.debug: %o",
    ]);
  });
});
