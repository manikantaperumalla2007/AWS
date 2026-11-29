// The WhatsApp side: one Baileys socket, linked as a companion device of the
// Instinct-registered WhatsApp account. Linking uses a pairing code (typed on
// the phone) when a phone number is in SSM, else a terminal QR (PRD fallback).
// Low profile to avoid bans: no online presence, no history sync, no link
// previews, and nothing is ever sent except what outbound.ts asks for.

import { rm, writeFile } from "node:fs/promises";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type AuthenticationCreds,
  type BaileysEventMap,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import { createBaileysLogger, type BaileysLogLevel } from "./baileys-log.js";
import { parsePairPhone } from "./config.js";
import { errInfo, mask, type Log } from "./log.js";
import type { TextSender } from "./outbound.js";

/** Pairing codes issued per run before giving up (each one pushes a notification to the phone). */
const MAX_PAIRING_CODES = 5;

/** While pairing by code, each of WhatsApp's QR refs lives this long, so one code stays usable for several minutes. */
const PAIRING_REF_MS = 60_000;

export const EXIT_NEEDS_OPERATOR = 2;

/** Linked = WhatsApp signed this device (pair-success). `registered` is only set by the pairing-code flow. */
export function isLinked(creds: Pick<AuthenticationCreds, "me" | "account">): boolean {
  return Boolean(creds.account && creds.me?.id);
}

export function formatPairingCode(code: string): string {
  const c = code.trim().toUpperCase();
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

export function pairingCodeLine(code: string): string {
  return `PAIRING CODE: ${formatPairingCode(code)} (WhatsApp > Linked devices > Link with phone number)`;
}

/** Status code of a Baileys disconnect (a Boom error), if any. */
export function disconnectStatus(error: unknown): number | undefined {
  const status = (error as { output?: { statusCode?: unknown } } | undefined)?.output?.statusCode;
  return typeof status === "number" ? status : undefined;
}

type ReconnectDecision =
  | { action: "exit"; exitCode: number; message: string }
  | { action: "reconnect"; delayMs: number };

/** 2 s, 4 s, 8 s ... capped at 60 s; attempt = reconnects since the last successful open. */
export function backoffMs(attempt: number): number {
  return Math.min(60_000, 2_000 * 2 ** Math.min(attempt, 5));
}

export function decideReconnect(status: number | undefined, attempt: number): ReconnectDecision {
  switch (status) {
    case DisconnectReason.loggedOut:
      return { action: "exit", exitCode: EXIT_NEEDS_OPERATOR, message: "LOGGED OUT: link the device again" };
    case DisconnectReason.connectionReplaced:
      return {
        action: "exit",
        exitCode: EXIT_NEEDS_OPERATOR,
        message:
          "CONNECTION REPLACED: another client is using this WhatsApp link (a second bridge?). " +
          "Stopped so the two do not keep kicking each other out.",
      };
    case DisconnectReason.forbidden:
      return {
        action: "exit",
        exitCode: EXIT_NEEDS_OPERATOR,
        message: "FORBIDDEN: WhatsApp refused this account (it may be restricted). Stopped; check the phone.",
      };
    case DisconnectReason.restartRequired:
      // Normal right after linking: WhatsApp asks for a fresh connection.
      return { action: "reconnect", delayMs: 0 };
    default:
      return { action: "reconnect", delayMs: backoffMs(attempt) };
  }
}

interface WhatsAppOptions {
  authDir: string;
  pairingCodeFile: string;
  pairPhoneParam: string;
  /** Raw SSM value of the pairing phone (null if the parameter does not exist). */
  readPairPhone: () => Promise<string | null>;
  onUpsert: (upsert: BaileysEventMap["messages.upsert"]) => void;
  onPhoneNumberShare: (share: BaileysEventMap["chats.phoneNumberShare"]) => void;
  /** Called once when the bridge must stop and wait for the operator (exit code 2). */
  onFatal: (exitCode: number) => void;
  log: Log;
  /** Writes a raw line to stdout (pairing code, QR). */
  print: (text: string) => void;
  baileysLogLevel: BaileysLogLevel;
}

export interface WhatsAppLink extends TextSender {
  downloadMedia(msg: WAMessage): Promise<Buffer>;
  /** Closes the socket without logging out (the link stays valid). */
  close(): void;
}

export async function startWhatsApp(opts: WhatsAppOptions): Promise<WhatsAppLink> {
  const { log } = opts;
  const { state, saveCreds } = await useMultiFileAuthState(opts.authDir);
  const logger = createBaileysLogger(log, opts.baileysLogLevel);
  let sock: WASocket | null = null;
  let connected = false;
  let stopping = false;
  let attempt = 0;
  let codesIssued = 0;
  let reconnectTimer: NodeJS.Timeout | undefined;

  const fatal = (exitCode: number, message: string, data?: Record<string, unknown>) => {
    if (stopping) return;
    stopping = true;
    log.error(message, data);
    opts.onFatal(exitCode);
  };

  const pairPhone = async (): Promise<string | null> => {
    let raw: string | null;
    try {
      raw = await opts.readPairPhone();
    } catch (err) {
      log.warn("could not read the pairing phone from SSM", { param: opts.pairPhoneParam, ...errInfo(err) });
      return null;
    }
    const phone = parsePairPhone(raw);
    if (!phone && raw?.trim() && raw.trim().toLowerCase() !== "not-set") {
      log.error(`pairing phone in SSM ${opts.pairPhoneParam} is not digits with country code; using a QR instead`);
    }
    return phone;
  };

  const issuePairingCode = async (s: WASocket, phone: string) => {
    if (codesIssued >= MAX_PAIRING_CODES) {
      fatal(
        EXIT_NEEDS_OPERATOR,
        `PAIRING NOT COMPLETED after ${MAX_PAIRING_CODES} codes. Restart the bridge (scripts/deploy-bridge.sh) for a new code.`,
      );
      s.end(undefined);
      return;
    }
    codesIssued++;
    try {
      const line = pairingCodeLine(await s.requestPairingCode(phone));
      opts.print(line);
      await writeFile(
        opts.pairingCodeFile,
        `${line}\nissued ${new Date().toISOString()} for the phone ending ${mask(phone)}; a new code replaces it after a few minutes\n`,
        { mode: 0o600 },
      );
    } catch (err) {
      log.error("could not get a pairing code", errInfo(err));
    }
  };

  const scheduleReconnect = (delayMs: number) => {
    if (stopping) return;
    reconnectTimer = setTimeout(() => void connect(), delayMs);
  };

  const connect = async () => {
    if (stopping) return;
    try {
      let phone: string | null = null;
      if (!isLinked(state.creds)) {
        // requestPairingCode() stores `me` before linking finishes; left behind by an
        // unfinished attempt, it would make Baileys try to log in instead of pairing.
        delete state.creds.me;
        phone = await pairPhone();
        log.warn(
          phone
            ? `NOT LINKED: requesting a pairing code for the phone ending ${mask(phone)}`
            : `NOT LINKED and no phone in SSM ${opts.pairPhoneParam}: showing a QR (WhatsApp > Linked devices > Link a device)`,
        );
      }
      const { version } = await fetchLatestBaileysVersion({ timeout: 10_000 });
      const s = makeWASocket({
        version,
        auth: state,
        logger,
        browser: Browsers.ubuntu("Chrome"),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        generateHighQualityLinkPreview: false,
        // Groups, broadcasts and newsletters are never needed: skip even decrypting them.
        shouldIgnoreJid: (jid) => /@(g\.us|broadcast|newsletter)$/.test(jid),
        ...(phone ? { qrTimeout: PAIRING_REF_MS } : {}),
      });
      sock = s;
      let codeRequested = false;

      s.ev.on("creds.update", () => void saveCreds().catch((err: unknown) => log.error("could not save WhatsApp credentials", errInfo(err))));
      s.ev.on("messages.upsert", opts.onUpsert);
      s.ev.on("chats.phoneNumberShare", opts.onPhoneNumberShare);
      s.ev.on("connection.update", (update) => {
        // The first QR means the server is ready for registration: the right moment for a pairing code.
        if (update.qr && !isLinked(state.creds)) {
          if (phone) {
            if (!codeRequested) {
              codeRequested = true;
              void issuePairingCode(s, phone);
            }
          } else {
            qrcode.generate(update.qr, { small: true }, (out) => opts.print(out));
          }
        }
        if (update.connection === "open") {
          connected = true;
          attempt = 0;
          codesIssued = 0;
          log.info("WhatsApp connected", { me: mask(s.user?.id ?? "") });
          void rm(opts.pairingCodeFile, { force: true }).catch(() => undefined);
        }
        if (update.connection === "close") {
          connected = false;
          if (sock === s) sock = null;
          if (stopping) return;
          const status = disconnectStatus(update.lastDisconnect?.error);
          const decision = decideReconnect(status, attempt);
          if (decision.action === "exit") {
            fatal(decision.exitCode, decision.message, { status });
            return;
          }
          attempt++;
          log.warn("WhatsApp connection closed; reconnecting", { status, inMs: decision.delayMs });
          scheduleReconnect(decision.delayMs);
        }
      });
    } catch (err) {
      const delayMs = backoffMs(attempt++);
      log.error("could not start the WhatsApp connection; retrying", { inMs: delayMs, ...errInfo(err) });
      scheduleReconnect(delayMs);
    }
  };

  await connect();

  return {
    isConnected: () => connected && sock !== null,
    async sendText(jid, text) {
      const s = sock;
      if (!s || !connected) throw new Error("WhatsApp is not connected");
      // linkPreview null: do not fetch the URLs in task messages from this host.
      await s.sendMessage(jid, { text, linkPreview: null });
    },
    async downloadMedia(msg) {
      const s = sock;
      if (!s) throw new Error("WhatsApp is not connected");
      return downloadMediaMessage(msg, "buffer", {}, { reuploadRequest: s.updateMediaMessage, logger });
    },
    close() {
      stopping = true;
      clearTimeout(reconnectTimer);
      connected = false;
      sock?.end(undefined);
      sock = null;
    },
  };
}
