// Bridge settings from the environment (written to /etc/govagent-bridge.env by
// scripts/deploy-bridge.sh) plus the two values that live in SSM: the Instinct
// JID (re-read every minute, so it can be set without a restart) and the phone
// number used for the pairing code.

import { dirname, join } from "node:path";
import { LIMITS } from "@govagent/shared";
import { jidNormalizedUser } from "@whiskeysockets/baileys";
import { BAILEYS_LOG_LEVELS, type BaileysLogLevel } from "./baileys-log.js";
import { errInfo, mask, type Log } from "./log.js";

export const CONFIG_DEFAULTS = {
  region: "ap-south-1",
  instinctJidParam: "/govagent/instinct-jid",
  pairPhoneParam: "/govagent/bridge-phone",
  authDir: "/var/lib/govagent-bridge/auth_info",
  minSendGapMs: LIMITS.minSecondsBetweenSends * 1000,
  baileysLogLevel: "warn",
} as const;

const INSTINCT_JID_REFRESH_MS = 60_000;

export interface BridgeConfig {
  outboundQueueUrl: string;
  inboundQueueUrl: string;
  screenshotBucket: string;
  region: string;
  instinctJidParam: string;
  pairPhoneParam: string;
  authDir: string;
  /** <AUTH_DIR>/../pairing-code.txt: the latest pairing code, removed once linked. */
  pairingCodeFile: string;
  /** <AUTH_DIR>/../last-job-id: survives restarts so screenshots keep their job folder. */
  lastJobFile: string;
  minSendGapMs: number;
  /** How much of Baileys' own logging is shown; whatever the level, only its text is (baileys-log.ts). */
  baileysLogLevel: BaileysLogLevel;
}

interface ConfigResult {
  config: BridgeConfig;
  /** Required variables that are unset; the bridge must not start without them. */
  missing: string[];
  warnings: string[];
}

export function loadConfig(env: Record<string, string | undefined>): ConfigResult {
  const missing: string[] = [];
  const warnings: string[] = [];
  const get = (name: string) => env[name]?.trim() || undefined;
  const required = (name: string) => {
    const value = get(name);
    if (!value) missing.push(name);
    return value ?? "";
  };

  const authDir = get("AUTH_DIR") ?? CONFIG_DEFAULTS.authDir;
  const stateDir = dirname(authDir);
  return {
    config: {
      outboundQueueUrl: required("OUTBOUND_QUEUE_URL"),
      inboundQueueUrl: required("INBOUND_QUEUE_URL"),
      screenshotBucket: required("SCREENSHOT_BUCKET"),
      region: get("AWS_REGION") ?? get("AWS_DEFAULT_REGION") ?? CONFIG_DEFAULTS.region,
      instinctJidParam: get("INSTINCT_JID_PARAM") ?? CONFIG_DEFAULTS.instinctJidParam,
      pairPhoneParam: get("PAIR_PHONE_PARAM") ?? CONFIG_DEFAULTS.pairPhoneParam,
      authDir,
      pairingCodeFile: join(stateDir, "pairing-code.txt"),
      lastJobFile: join(stateDir, "last-job-id"),
      minSendGapMs: parseSendGap(get("MIN_SEND_GAP_MS"), warnings),
      baileysLogLevel: parseBaileysLogLevel(get("BAILEYS_LOG_LEVEL"), warnings),
    },
    missing,
    warnings,
  };
}

/** PRD Phase 4: at least 3 s between sends. The env var can only make the gap longer. */
function parseSendGap(raw: string | undefined, warnings: string[]): number {
  const floor = CONFIG_DEFAULTS.minSendGapMs;
  if (raw === undefined) return floor;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    warnings.push(`MIN_SEND_GAP_MS "${raw}" is not a whole number of milliseconds; using ${floor}`);
    return floor;
  }
  if (value < floor) {
    warnings.push(`MIN_SEND_GAP_MS ${value} is below the ${floor} ms minimum; using ${floor}`);
    return floor;
  }
  return value;
}

function parseBaileysLogLevel(raw: string | undefined, warnings: string[]): BaileysLogLevel {
  const fallback = CONFIG_DEFAULTS.baileysLogLevel;
  if (raw === undefined) return fallback;
  const level = BAILEYS_LOG_LEVELS.find((name) => name === raw.toLowerCase());
  if (!level) warnings.push(`BAILEYS_LOG_LEVEL "${raw}" is not one of ${BAILEYS_LOG_LEVELS.join(", ")}; using ${fallback}`);
  return level ?? fallback;
}

type ParsedJid = { ok: true; jid: string } | { ok: false; reason: "not_set" | "invalid" };

/**
 * The SSM value may be a full JID or just the number with country code.
 * "not-set" (the stack's placeholder) or empty means: send nothing. Group,
 * broadcast and newsletter JIDs are rejected: the bridge only talks to one person.
 */
export function parseInstinctJid(raw: string | null | undefined): ParsedJid {
  const value = raw?.trim() ?? "";
  if (value === "" || value.toLowerCase() === "not-set") return { ok: false, reason: "not_set" };
  if (!value.includes("@")) {
    const digits = digitsOnly(value);
    return digits ? { ok: true, jid: `${digits}@s.whatsapp.net` } : { ok: false, reason: "invalid" };
  }
  const jid = jidNormalizedUser(value.toLowerCase());
  return /^\d{5,20}@(s\.whatsapp\.net|lid)$/.test(jid) ? { ok: true, jid } : { ok: false, reason: "invalid" };
}

/** Pairing phone: digits with country code, no "+" (spaces, dashes and a leading "+" are tolerated). */
export function parsePairPhone(raw: string | null | undefined): string | null {
  const value = raw?.trim() ?? "";
  return value === "" || value.toLowerCase() === "not-set" ? null : digitsOnly(value);
}

function digitsOnly(value: string): string | null {
  const cleaned = value.replace(/[\s\-()]/g, "").replace(/^\+/, "");
  return /^\d{8,15}$/.test(cleaned) ? cleaned : null;
}

interface InstinctJidWatcher {
  /** The current Instinct JID, or null while it is not set (then nothing is sent or forwarded). */
  current(): string | null;
  /** Reads SSM once now. A failed read keeps the last known value. */
  refresh(): Promise<void>;
  /** First read, then a re-read every minute. */
  start(): Promise<void>;
  stop(): void;
}

export function createInstinctJidWatcher(opts: {
  read: () => Promise<string | null>;
  paramName: string;
  log: Log;
}): InstinctJidWatcher {
  let jid: string | null = null;
  let timer: NodeJS.Timeout | undefined;

  const refresh = async () => {
    let raw: string | null;
    try {
      raw = await opts.read();
    } catch (err) {
      opts.log.warn("could not read the Instinct JID from SSM; keeping the last value", {
        param: opts.paramName,
        ...errInfo(err),
      });
      return;
    }
    const parsed = parseInstinctJid(raw);
    if (!parsed.ok) {
      jid = null;
      opts.log.error(
        `INSTINCT JID ${parsed.reason === "not_set" ? "NOT SET" : "INVALID"}: put Instinct's WhatsApp number ` +
          `(digits with country code, or <digits>@s.whatsapp.net) in SSM ${opts.paramName}. ` +
          "Nothing is sent or forwarded until then.",
      );
      return;
    }
    if (parsed.jid !== jid) opts.log.info("Instinct JID set", { jid: mask(parsed.jid) });
    jid = parsed.jid;
  };

  return {
    current: () => jid,
    refresh,
    async start() {
      await refresh();
      timer = setInterval(() => void refresh(), INSTINCT_JID_REFRESH_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}
