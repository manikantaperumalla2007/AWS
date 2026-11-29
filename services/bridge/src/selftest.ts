// `bridge.mjs --selftest`: proves the bundle loads (Baileys, AWS SDK, shared
// code) and the message path works, without touching the network or AWS.
// scripts/deploy-bridge.sh runs it before uploading and again on the instance.

import { InboundMessageSchema, screenshotKey } from "@govagent/shared";
import makeWASocket, { useMultiFileAuthState } from "@whiskeysockets/baileys";
import { ulid } from "ulid";
import { createAwsAdapters } from "./aws.js";
import { createBaileysLogger } from "./baileys-log.js";
import { CONFIG_DEFAULTS, loadConfig, parseInstinctJid } from "./config.js";
import { buildInboundMessage, classifyIncoming, extractContent } from "./inbound.js";
import { createLog } from "./log.js";
import { parseOutbound } from "./outbound.js";
import { formatPairingCode } from "./whatsapp.js";

function check(condition: boolean, what: string): void {
  if (!condition) throw new Error(`selftest failed: ${what}`);
}

export function runSelftest(print: (line: string) => void): void {
  const { config, missing } = loadConfig({
    OUTBOUND_QUEUE_URL: "https://sqs.ap-south-1.amazonaws.com/000000000000/govagent-outbound.fifo",
    INBOUND_QUEUE_URL: "https://sqs.ap-south-1.amazonaws.com/000000000000/govagent-inbound.fifo",
    SCREENSHOT_BUCKET: "selftest-bucket",
  });
  check(missing.length === 0, "config");
  check(config.authDir === CONFIG_DEFAULTS.authDir && config.minSendGapMs >= 3000, "config defaults");
  check(typeof makeWASocket === "function" && typeof useMultiFileAuthState === "function", "Baileys exports");
  createAwsAdapters(config); // builds the SDK clients; makes no request
  check(formatPairingCode("abcd1234") === "ABCD-1234", "pairing code format");

  const jid = parseInstinctJid("919800000000");
  check(jid.ok, "Instinct JID parsing");
  const instinctJid = jid.ok ? jid.jid : "";
  const now = Date.now();
  const sample = {
    key: { remoteJid: instinctJid, fromMe: false, id: "SELFTEST0001" },
    messageTimestamp: Math.floor(now / 1000),
    message: { imageMessage: { caption: "STATUS: selftest", mimetype: "image/png" } },
  };
  const decision = classifyIncoming(sample, { instinctJid, lidToPn: new Map(), nowMs: now });
  check(decision.accept, "classify a message from Instinct");
  const content = extractContent(sample.message);
  check(content.image?.mimeType === "image/png" && content.text === "STATUS: selftest", "extract text and image");
  const inbound = buildInboundMessage({
    waMessageId: decision.accept ? decision.waMessageId : "",
    from: decision.accept ? decision.from : "",
    receivedAt: new Date(now).toISOString(),
    text: content.text,
    image: { s3Key: screenshotKey("J23456", ulid(), "image/png"), mimeType: "image/png" },
  });
  check(InboundMessageSchema.safeParse(JSON.parse(JSON.stringify(inbound))).success, "InboundMessage round trip");
  check(
    parseOutbound(JSON.stringify({ v: 1, jobId: "J23456", kind: "TASK", text: "selftest", createdAt: inbound.receivedAt }))
      .ok,
    "OutboundMessage parsing",
  );

  const lines: string[] = [];
  createBaileysLogger(createLog((line) => lines.push(line)), config.baileysLogLevel).error(
    { node: { attrs: { from: instinctJid, notify: "Selftest Name" } } },
    "selftest",
  );
  check(lines.length === 1 && lines[0] === "ERROR baileys: selftest", "Baileys log lines carry no message node");
  print("selftest ok");
}
