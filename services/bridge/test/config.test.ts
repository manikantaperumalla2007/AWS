import { describe, expect, it } from "vitest";
import {
  CONFIG_DEFAULTS,
  createInstinctJidWatcher,
  loadConfig,
  parseInstinctJid,
  parsePairPhone,
} from "../src/config.js";
import { createLog } from "../src/log.js";

const REQUIRED = {
  OUTBOUND_QUEUE_URL: "https://sqs.ap-south-1.amazonaws.com/1/govagent-outbound.fifo",
  INBOUND_QUEUE_URL: "https://sqs.ap-south-1.amazonaws.com/1/govagent-inbound.fifo",
  SCREENSHOT_BUCKET: "govagent-screenshots-1-ap-south-1",
};

describe("loadConfig", () => {
  it("applies the defaults", () => {
    const { config, missing, warnings } = loadConfig(REQUIRED);
    expect(missing).toEqual([]);
    expect(warnings).toEqual([]);
    expect(config).toEqual({
      outboundQueueUrl: REQUIRED.OUTBOUND_QUEUE_URL,
      inboundQueueUrl: REQUIRED.INBOUND_QUEUE_URL,
      screenshotBucket: REQUIRED.SCREENSHOT_BUCKET,
      region: "ap-south-1",
      instinctJidParam: "/govagent/instinct-jid",
      pairPhoneParam: "/govagent/bridge-phone",
      authDir: "/var/lib/govagent-bridge/auth_info",
      pairingCodeFile: "/var/lib/govagent-bridge/pairing-code.txt",
      lastJobFile: "/var/lib/govagent-bridge/last-job-id",
      minSendGapMs: 3000,
      baileysLogLevel: "warn",
    });
  });

  it("lists every missing required variable", () => {
    expect(loadConfig({ OUTBOUND_QUEUE_URL: " " }).missing).toEqual([
      "OUTBOUND_QUEUE_URL",
      "INBOUND_QUEUE_URL",
      "SCREENSHOT_BUCKET",
    ]);
  });

  it("reads overrides and puts the state files next to AUTH_DIR", () => {
    const { config } = loadConfig({
      ...REQUIRED,
      AWS_REGION: "eu-west-1",
      INSTINCT_JID_PARAM: "/x/jid",
      PAIR_PHONE_PARAM: "/x/phone",
      AUTH_DIR: "/tmp/bridge/auth",
      MIN_SEND_GAP_MS: "5000",
    });
    expect(config.region).toBe("eu-west-1");
    expect(config.instinctJidParam).toBe("/x/jid");
    expect(config.pairPhoneParam).toBe("/x/phone");
    expect(config.authDir).toBe("/tmp/bridge/auth");
    expect(config.pairingCodeFile).toBe("/tmp/bridge/pairing-code.txt");
    expect(config.lastJobFile).toBe("/tmp/bridge/last-job-id");
    expect(config.minSendGapMs).toBe(5000);
  });

  it("never lets MIN_SEND_GAP_MS go below 3 s", () => {
    const low = loadConfig({ ...REQUIRED, MIN_SEND_GAP_MS: "500" });
    expect(low.config.minSendGapMs).toBe(CONFIG_DEFAULTS.minSendGapMs);
    expect(low.warnings[0]).toMatch(/below/);
    const junk = loadConfig({ ...REQUIRED, MIN_SEND_GAP_MS: "3s" });
    expect(junk.config.minSendGapMs).toBe(3000);
    expect(junk.warnings[0]).toMatch(/not a whole number/);
  });

  it("accepts a known BAILEYS_LOG_LEVEL and falls back to warn, with a warning, on anything else", () => {
    const debug = loadConfig({ ...REQUIRED, BAILEYS_LOG_LEVEL: "DEBUG" });
    expect(debug.config.baileysLogLevel).toBe("debug");
    expect(debug.warnings).toEqual([]);
    expect(loadConfig({ ...REQUIRED, BAILEYS_LOG_LEVEL: "silent" }).config.baileysLogLevel).toBe("silent");
    const junk = loadConfig({ ...REQUIRED, BAILEYS_LOG_LEVEL: "verbose" });
    expect(junk.config.baileysLogLevel).toBe("warn");
    expect(junk.warnings).toEqual([
      'BAILEYS_LOG_LEVEL "verbose" is not one of trace, debug, info, warn, error, fatal, silent; using warn',
    ]);
  });
});

describe("parseInstinctJid", () => {
  it.each([
    [undefined, "not_set"],
    [null, "not_set"],
    ["", "not_set"],
    ["  ", "not_set"],
    ["not-set", "not_set"],
    ["NOT-SET", "not_set"],
    ["hello", "invalid"],
    ["12345", "invalid"],
    ["120363000000000000@g.us", "invalid"],
    ["status@broadcast", "invalid"],
    ["abc@s.whatsapp.net", "invalid"],
  ])("%j -> %s", (raw, reason) => {
    expect(parseInstinctJid(raw)).toEqual({ ok: false, reason });
  });

  it.each([
    ["919876543210", "919876543210@s.whatsapp.net"],
    ["+91 98765-43210", "919876543210@s.whatsapp.net"],
    ["919876543210@s.whatsapp.net", "919876543210@s.whatsapp.net"],
    [" 919876543210:12@s.whatsapp.net ", "919876543210@s.whatsapp.net"],
    ["919876543210@c.us", "919876543210@s.whatsapp.net"],
    ["123456789012345@lid", "123456789012345@lid"],
  ])("%j -> %s", (raw, jid) => {
    expect(parseInstinctJid(raw)).toEqual({ ok: true, jid });
  });
});

describe("parsePairPhone", () => {
  it("accepts digits with country code and tolerates formatting", () => {
    expect(parsePairPhone("919876543210")).toBe("919876543210");
    expect(parsePairPhone("+91 98765 43210")).toBe("919876543210");
  });
  it("rejects empty, placeholder and malformed values", () => {
    expect(parsePairPhone(null)).toBeNull();
    expect(parsePairPhone("")).toBeNull();
    expect(parsePairPhone("not-set")).toBeNull();
    expect(parsePairPhone("98765")).toBeNull();
    expect(parsePairPhone("91987654321x")).toBeNull();
  });
});

describe("createInstinctJidWatcher", () => {
  const setup = (values: Array<string | null | Error>) => {
    const lines: string[] = [];
    const watcher = createInstinctJidWatcher({
      read: async () => {
        const next = values.shift();
        if (next instanceof Error) throw next;
        return next ?? null;
      },
      paramName: "/govagent/instinct-jid",
      log: createLog((l) => lines.push(l)),
    });
    return { watcher, lines };
  };

  it("stays null and logs loudly while the JID is not set", async () => {
    const { watcher, lines } = setup(["not-set", null]);
    await watcher.refresh();
    expect(watcher.current()).toBeNull();
    await watcher.refresh();
    expect(watcher.current()).toBeNull();
    expect(lines.filter((l) => l.startsWith("ERROR INSTINCT JID NOT SET"))).toHaveLength(2);
    expect(lines[0]).toContain("/govagent/instinct-jid");
  });

  it("picks up a JID set later, and drops it again when reset to not-set", async () => {
    const { watcher, lines } = setup(["not-set", "919876543210", "919876543210@s.whatsapp.net", "not-set"]);
    await watcher.refresh();
    await watcher.refresh();
    expect(watcher.current()).toBe("919876543210@s.whatsapp.net");
    await watcher.refresh();
    expect(lines.filter((l) => l.includes("Instinct JID set"))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("919876543210");
    await watcher.refresh();
    expect(watcher.current()).toBeNull();
  });

  it("keeps the last JID when SSM cannot be read", async () => {
    const { watcher, lines } = setup(["919876543210", new Error("throttled")]);
    await watcher.refresh();
    await watcher.refresh();
    expect(watcher.current()).toBe("919876543210@s.whatsapp.net");
    expect(lines.some((l) => l.startsWith("WARN could not read the Instinct JID"))).toBe(true);
  });

  it("treats an invalid value as not set", async () => {
    const { watcher, lines } = setup(["120363000000000000@g.us"]);
    await watcher.refresh();
    expect(watcher.current()).toBeNull();
    expect(lines[0]).toMatch(/^ERROR INSTINCT JID INVALID/);
  });

  it("start() reads once immediately", async () => {
    const { watcher } = setup(["919876543210"]);
    await watcher.start();
    expect(watcher.current()).toBe("919876543210@s.whatsapp.net");
    watcher.stop();
  });
});
