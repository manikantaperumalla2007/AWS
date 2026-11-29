import { DisconnectReason } from "@whiskeysockets/baileys";
import { describe, expect, it } from "vitest";
import {
  backoffMs,
  decideReconnect,
  disconnectStatus,
  EXIT_NEEDS_OPERATOR,
  formatPairingCode,
  isLinked,
  pairingCodeLine,
} from "../src/whatsapp.js";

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
