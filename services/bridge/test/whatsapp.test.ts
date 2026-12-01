import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DisconnectReason, type AuthenticationCreds } from "@whiskeysockets/baileys";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLog } from "../src/log.js";
import {
  backoffMs,
  CLIENT_OUTDATED,
  currentWaVersion,
  decideReconnect,
  disconnectStatus,
  EXIT_NEEDS_OPERATOR,
  formatPairingCode,
  isLinked,
  pairingCodeLine,
  parseClientRevision,
  startWhatsApp,
  type WhatsAppLink,
} from "../src/whatsapp.js";

/** One entry per makeWASocket() call: the config Baileys was given and the event handlers the bridge registered. */
interface FakeSocket {
  config: { logger: { error(record: unknown, msg?: string): void }; auth: { creds: Partial<AuthenticationCreds> }; qrTimeout?: number };
  emit(event: string, payload: unknown): void;
  requestPairingCode: ReturnType<typeof vi.fn>;
}
const sockets = vi.hoisted(() => [] as FakeSocket[]);

// The real socket needs WhatsApp's servers; everything else in Baileys stays real.
vi.mock("@whiskeysockets/baileys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@whiskeysockets/baileys")>();
  const makeWASocket = (config: FakeSocket["config"]) => {
    const handlers = new Map<string, (payload: unknown) => void>();
    const requestPairingCode = vi.fn(async () => "abcd1234");
    sockets.push({ config, emit: (event, payload) => handlers.get(event)?.(payload), requestPairingCode });
    return {
      ev: { on: (event: string, handler: (payload: unknown) => void) => handlers.set(event, handler) },
      end: () => undefined,
      requestPairingCode,
      user: { id: "919800000000:3@s.whatsapp.net" },
    };
  };
  return {
    ...actual,
    default: makeWASocket,
    makeWASocket,
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
  };
});

describe("decideReconnect", () => {
  it("stops with exit code 2 when logged out", () => {
    expect(decideReconnect(DisconnectReason.loggedOut, 0)).toEqual({
      action: "exit",
      exitCode: 2,
      message: "LOGGED OUT: link the device again",
    });
    expect(EXIT_NEEDS_OPERATOR).toBe(2);
  });

  it("stops when another client replaced the connection or WhatsApp forbids the account", () => {
    expect(decideReconnect(DisconnectReason.connectionReplaced, 0)).toMatchObject({ action: "exit", exitCode: 2 });
    expect(decideReconnect(DisconnectReason.forbidden, 0)).toMatchObject({ action: "exit", exitCode: 2 });
  });

  it("reconnects at once when WhatsApp asks for a restart (right after linking)", () => {
    expect(decideReconnect(DisconnectReason.restartRequired, 4)).toEqual({ action: "reconnect", delayMs: 0 });
  });

  it("backs off on other disconnects", () => {
    for (const status of [DisconnectReason.connectionClosed, DisconnectReason.connectionLost, 405, 500, undefined]) {
      expect(decideReconnect(status, 1)).toEqual({ action: "reconnect", delayMs: 4000 });
    }
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(backoffMs)).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  });
});

describe("disconnectStatus", () => {
  it("reads a Boom status code", () => {
    expect(disconnectStatus({ output: { statusCode: 401 } })).toBe(401);
    expect(disconnectStatus(new Error("x"))).toBeUndefined();
    expect(disconnectStatus(undefined)).toBeUndefined();
  });
});

describe("pairing code", () => {
  it("is shown as XXXX-XXXX in one clear line", () => {
    expect(formatPairingCode("abcd1234")).toBe("ABCD-1234");
    expect(pairingCodeLine("ABCD1234")).toBe(
      "PAIRING CODE: ABCD-1234 (WhatsApp > Linked devices > Link with phone number)",
    );
  });
});

describe("isLinked", () => {
  it("needs both the signed account and our own JID", () => {
    expect(isLinked({})).toBe(false);
    expect(isLinked({ me: { id: "919800000000@s.whatsapp.net", name: "~" } })).toBe(false);
    expect(isLinked({ me: { id: "919800000000:5@s.whatsapp.net" }, account: {} })).toBe(true);
  });
});

describe("WhatsApp Web version", () => {
  // The service worker as web.whatsapp.com serves it: JSON with escaped quotes inside a JS string.
  const SW = 'self.__swData=JSON.parse(/*BTDS*/"{\\"dynamic_data\\":{\\"SiteData\\":{\\"server_revision\\":1056653580,\\"client_revision\\":1056653580}}}");';
  const response = (body: string, ok = true) => ({ ok, text: async () => body }) as unknown as Response;
  const quietLog = () => createLog(() => undefined);

  it("reads the client revision from the service worker, escaped or not", () => {
    expect(parseClientRevision(SW)).toBe(1056653580);
    expect(parseClientRevision('{"client_revision": 1056653581}')).toBe(1056653581);
    expect(parseClientRevision("<html>no revision here</html>")).toBeNull();
  });

  it("announces WhatsApp Web's live version when Baileys' list lags behind (the 405 lockout)", async () => {
    const fetchImpl = vi.fn(async () => response(SW));
    expect(await currentWaVersion(quietLog(), fetchImpl as unknown as typeof fetch)).toEqual([2, 3000, 1056653580]);
    // Browser-like headers: without them web.whatsapp.com leaves the revision out.
    expect(fetchImpl).toHaveBeenCalledWith("https://web.whatsapp.com/sw.js", expect.objectContaining({ headers: expect.objectContaining({ "sec-fetch-site": "none" }) }));
  });

  it("falls back to Baileys' list when web.whatsapp.com can't be read, and says so", async () => {
    const lines: string[] = [];
    const log = createLog((l) => lines.push(l));
    for (const fetchImpl of [async () => response("", false), async () => response("<html></html>"), async () => { throw new Error("offline"); }]) {
      expect(await currentWaVersion(log, fetchImpl as unknown as typeof fetch)).toEqual([2, 3000, 0]);
    }
    expect(lines.filter((l) => l.includes("could not read WhatsApp Web's current version"))).toHaveLength(3);
  });

  it("never goes below Baileys' list", async () => {
    const older = response('"client_revision":100000');
    expect(await currentWaVersion(quietLog(), (async () => older) as unknown as typeof fetch)).toEqual([2, 3000, 0].map((n, i) => (i === 2 ? Math.max(n, 100000) : n)));
  });

  it("405 is the client-outdated code", () => {
    expect(CLIENT_OUTDATED).toBe(405);
  });
});

describe("startWhatsApp", () => {
  let link: WhatsAppLink | undefined;
  afterEach(() => {
    link?.close();
    link = undefined;
    sockets.length = 0;
  });

  async function start(pairPhone: string | null) {
    const dir = await mkdtemp(join(tmpdir(), "bridge-wa-"));
    const lines: string[] = [];
    const printed: string[] = [];
    const onFatal = vi.fn();
    const pairingCodeFile = join(dir, "pairing-code.txt");
    link = await startWhatsApp({
      authDir: join(dir, "auth_info"),
      pairingCodeFile,
      pairPhoneParam: "/govagent/bridge-phone",
      readPairPhone: async () => pairPhone,
      onUpsert: () => undefined,
      onPhoneNumberShare: () => undefined,
      onFatal,
      log: createLog((l) => lines.push(l)),
      print: (text) => printed.push(text),
      baileysLogLevel: "warn",
      waVersion: async () => [2, 3000, 1056653580],
    });
    return { link, lines, printed, onFatal, pairingCodeFile };
  }
  const socket = (index: number) => sockets[index] as FakeSocket;
  /** What WhatsApp's pair-success does to the credentials. */
  const markLinked = (creds: Partial<AuthenticationCreds>) =>
    Object.assign(creds, { me: { id: "919800000000:3@s.whatsapp.net" }, account: {} });
  const close = (status: number) => ({ connection: "close", lastDisconnect: { error: { output: { statusCode: status } } } });

  it("hands Baileys a logger that writes through the bridge log and leaves the message node out", async () => {
    const { lines } = await start(null);
    const node = { tag: "message", attrs: { from: "123456789012345@lid", notify: "Some Business" }, content: [] };
    socket(0).config.logger.error({ error: new Error("Bad MAC"), node }, "error in handling message");
    expect(lines.at(-1)).toBe('ERROR baileys: error in handling message {"error":"Error","message":"Bad MAC"}');
    expect(lines.join("\n")).not.toMatch(/123456789012345|Some Business/);
  });

  it("links by pairing code, reconnects at once on the 515 restart, and is connected without a second code", async () => {
    const { link, lines, printed, pairingCodeFile } = await start("919800000000");
    expect(lines).toEqual(["WARN NOT LINKED: requesting a pairing code for the phone ending …0000", 'INFO connecting to WhatsApp {"version":"2.3000.1056653580"}']);
    expect(socket(0).config.qrTimeout).toBe(60_000);
    expect((socket(0).config as unknown as { version: number[] }).version).toEqual([2, 3000, 1056653580]);

    socket(0).emit("connection.update", { qr: "ref-1" });
    socket(0).emit("connection.update", { qr: "ref-2" });
    await vi.waitFor(async () => expect(await readFile(pairingCodeFile, "utf8")).toContain("PAIRING CODE: ABCD-1234"));
    expect(socket(0).requestPairingCode.mock.calls).toEqual([["919800000000"]]);
    expect(printed).toEqual(["PAIRING CODE: ABCD-1234 (WhatsApp > Linked devices > Link with phone number)"]);
    expect(await readFile(pairingCodeFile, "utf8")).not.toContain("919800000000");

    markLinked(socket(0).config.auth.creds);
    socket(0).emit("connection.update", close(DisconnectReason.restartRequired));
    expect(lines.at(-1)).toBe('WARN WhatsApp connection closed; reconnecting {"status":515,"inMs":0}');
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(socket(1).config.qrTimeout).toBeUndefined();
    expect(link.isConnected()).toBe(false);

    socket(1).emit("connection.update", { connection: "open" });
    expect(link.isConnected()).toBe(true);
    expect(lines.at(-1)).toBe('INFO WhatsApp connected {"me":"…0000@s.whatsapp.net"}');
    await vi.waitFor(async () => expect(await stat(pairingCodeFile).catch(() => null)).toBeNull());
    expect(socket(1).requestPairingCode).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.includes("NOT LINKED"))).toHaveLength(1);
  });

  it("shows a QR when no pairing phone is stored", async () => {
    const { lines, printed } = await start(null);
    expect(lines[0]).toMatch(/^WARN NOT LINKED and no phone in SSM \/govagent\/bridge-phone: showing a QR/);
    socket(0).emit("connection.update", { qr: "2@abc,def,ghi" });
    expect(socket(0).requestPairingCode).not.toHaveBeenCalled();
    expect(printed).toHaveLength(1);
    expect(printed[0]).toMatch(/[▄█▀]/);
  });

  it("stops for the operator, without reconnecting, when the phone logged the device out", async () => {
    const { link, lines, onFatal } = await start(null);
    markLinked(socket(0).config.auth.creds);
    socket(0).emit("connection.update", { connection: "open" });
    socket(0).emit("connection.update", close(DisconnectReason.loggedOut));
    expect(onFatal.mock.calls).toEqual([[2]]);
    expect(lines.at(-1)).toBe('ERROR LOGGED OUT: link the device again {"status":401}');
    expect(link.isConnected()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sockets).toHaveLength(1);
  });
});
