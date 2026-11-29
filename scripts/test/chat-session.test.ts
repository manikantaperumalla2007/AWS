import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  formatAssistantMessage,
  loadSession,
  parseCommand,
  profileHash,
  profileSyncPatch,
  saveSession,
  waitForReplies,
  type ChatSession,
} from "../lib/chat-session.js";
import { makePalette } from "../lib/format.js";

describe("parseCommand", () => {
  it("treats plain text as a message and parses the slash commands", () => {
    expect(parseCommand("  my electricity bill is wrong ")).toEqual({ type: "say", text: "my electricity bill is wrong" });
    expect(parseCommand("")).toEqual({ type: "empty" });
    expect(parseCommand("/set address 12 Sample Street,  Test Nagar")).toEqual({
      type: "set",
      field: "address",
      value: "12 Sample Street,  Test Nagar",
    });
    expect(parseCommand("/unset pincode")).toEqual({ type: "unset", field: "pincode" });
    expect(parseCommand("/JOB")).toEqual({ type: "job" });
    expect(parseCommand("/events")).toEqual({ type: "events" });
    expect(parseCommand("/new")).toEqual({ type: "new" });
    expect(parseCommand("/help")).toEqual({ type: "help" });
    expect(parseCommand("/quit")).toEqual({ type: "quit" });
    expect(parseCommand("/exit")).toEqual({ type: "quit" });
  });

  it("reports usage errors and unknown commands", () => {
    expect(parseCommand("/set mobile")).toMatchObject({ type: "invalid", message: "Usage: /set <field> <value>" });
    expect(parseCommand("/unset")).toMatchObject({ type: "invalid" });
    expect(parseCommand("/unset a b")).toMatchObject({ type: "invalid" });
    expect(parseCommand("/frobnicate")).toMatchObject({ type: "invalid", message: expect.stringContaining("/frobnicate") });
  });
});

describe("waitForReplies", () => {
  /** Fake clock: sleep() advances time; poll() returns scripted counts at given times. */
  function fake(arrivals: Record<number, number>) {
    let t = 0;
    const polledAt: number[] = [];
    return {
      polledAt,
      opts: { now: () => t, sleep: async (ms: number) => void (t += ms) },
      poll: async () => {
        polledAt.push(t);
        return arrivals[t] ?? 0;
      },
    };
  }

  it("stops 5 s after the last reply", async () => {
    const f = fake({ 3000: 1, 4500: 1 });
    const n = await waitForReplies(f.poll, { waitMs: 60_000, quietMs: 5000, pollMs: 1500, ...f.opts });
    expect(n).toBe(2);
    // Last reply at 4.5 s; at 9 s only 4.5 s were quiet, at 10.5 s it's 6 s: stop.
    expect(f.polledAt).toEqual([1500, 3000, 4500, 6000, 7500, 9000, 10_500]);
  });

  it("gives up after the wait time when nothing arrives", async () => {
    const f = fake({});
    const n = await waitForReplies(f.poll, { waitMs: 10_000, quietMs: 5000, pollMs: 1500, ...f.opts });
    expect(n).toBe(0);
    expect(f.polledAt.at(-1)).toBe(10_500);
  });

  it("a late reply keeps waiting for the quiet period only up to the wait time", async () => {
    const f = fake({ 9000: 1 });
    const n = await waitForReplies(f.poll, { waitMs: 10_000, quietMs: 5000, pollMs: 1500, ...f.opts });
    expect(n).toBe(1);
    expect(f.polledAt.at(-1)).toBe(10_500);
  });
});

describe("session file", () => {
  const session: ChatSession = {
    apiUrl: "https://api.example.com",
    userId: "u1",
    conversationId: "c1",
    cursor: "2026-11-29T09:00:00.000Z#01J",
    lastJobId: "J7K2Q9",
    profileHash: "abc",
    profileFields: ["full_name"],
  };

  it("round-trips and is private to the user", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-"));
    const path = join(dir, "s.json");
    await saveSession(path, session);
    expect(await loadSession(path)).toEqual(session);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("returns null for missing, broken or incomplete files and fills optional fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-"));
    expect(await loadSession(join(dir, "none.json"))).toBeNull();
    await writeFile(join(dir, "bad.json"), "{");
    expect(await loadSession(join(dir, "bad.json"))).toBeNull();
    await writeFile(join(dir, "partial.json"), JSON.stringify({ apiUrl: "x", userId: "u" }));
    expect(await loadSession(join(dir, "partial.json"))).toBeNull();
    await writeFile(join(dir, "old.json"), JSON.stringify({ apiUrl: "x", userId: "u", conversationId: "c" }));
    expect(await loadSession(join(dir, "old.json"))).toEqual({
      apiUrl: "x",
      userId: "u",
      conversationId: "c",
      cursor: null,
      lastJobId: null,
      profileHash: "",
      profileFields: [],
    });
  });
});

describe("profile sync", () => {
  it("hashes independent of key order and changes with any value", () => {
    expect(profileHash({ a: "1", b: "2" })).toBe(profileHash({ b: "2", a: "1" }));
    expect(profileHash({ a: "1", b: "2" })).not.toBe(profileHash({ a: "1", b: "3" }));
    expect(profileHash({ full_name: "Test User" })).toMatch(/^[0-9a-f]{64}$/);
  });

  it("sets every current field and removes ones deleted from the env file", () => {
    expect(profileSyncPatch(["full_name", "pincode"], { full_name: "Test User", city: "X" })).toEqual({
      full_name: "Test User",
      city: "X",
      pincode: null,
    });
  });
});

describe("formatAssistantMessage", () => {
  it("shows the job id, indents continuation lines and lists screenshot URLs", () => {
    const text = formatAssistantMessage(
      {
        sk: "s",
        role: "assistant",
        text: "Done. Complaint number SIM-1.\nFor your records:",
        attachments: [{ key: "jobs/J1/a.png", url: "https://s3.example.com/a.png?sig" }],
        jobId: "J1",
        createdAt: "2026-11-29T09:00:00Z",
      },
      makePalette(false),
    );
    expect(text).toBe(
      "assistant [J1]> Done. Complaint number SIM-1.\n  For your records:\n  screenshot: https://s3.example.com/a.png?sig",
    );
  });
});
