import { newSortKey } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import { START, setup, userAndConversation } from "./helpers.js";

const MISSING_ID = "0d7d3c39-1111-4222-8333-444455556666";

describe("POST /conversations", () => {
  it("creates an empty conversation for an existing user", async () => {
    const h = setup();
    const user = await h.call("POST /users", { body: { profile: {} } });
    h.clock.advance(1000);
    const res = await h.call("POST /conversations", { body: { userId: user.body.userId } });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body)).toEqual(["conversationId"]);
    const at = new Date(START.getTime() + 1000).toISOString();
    expect(h.store.conversations.get(res.body.conversationId)).toEqual({
      conversationId: res.body.conversationId,
      userId: user.body.userId,
      language: null,
      activeJobId: null,
      contextStartSk: null,
      createdAt: at,
      updatedAt: at,
    });
  });

  it("404s when the user doesn't exist", async () => {
    const h = setup();
    const res = await h.call("POST /conversations", { body: { userId: MISSING_ID } });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "user not found" });
    expect(h.store.conversations.size).toBe(0);
  });

  it("400s on a missing or malformed userId, without echoing it", async () => {
    const h = setup();
    const missing = await h.call("POST /conversations", { body: {} });
    expect(missing.status).toBe(400);
    expect(missing.body.details).toEqual([{ path: "userId", message: expect.any(String) }]);

    const malformed = await h.call("POST /conversations", { body: { userId: "user-secret-42" } });
    expect(malformed.status).toBe(400);
    expect(malformed.raw).not.toContain("user-secret-42");
  });
});

describe("POST /conversations/{id}/messages", () => {
  it("saves the message, touches the conversation, invokes processing and returns 202", async () => {
    const h = setup();
    const { conversationId } = await userAndConversation(h);
    h.clock.advance(5000);
    const now = h.clock.now().toISOString();

    const res = await h.call("POST /conversations/{id}/messages", {
      params: { id: conversationId },
      body: { text: "  my electricity bill is wrong  " },
    });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ accepted: true, sk: expect.any(String) });
    const sk = res.body.sk as string;
    expect(sk.startsWith(`${now}#`)).toBe(true);
    expect(sk).toMatch(/#[0-9A-Z]{26}$/);
    expect(await h.store.getMessage(conversationId, sk)).toEqual({
      conversationId,
      sk,
      role: "user",
      text: "my electricity bill is wrong",
      attachments: [],
      jobId: null,
    });
    expect(h.store.conversations.get(conversationId)?.updatedAt).toBe(now);
    expect(h.invoker.calls).toEqual([{ conversationId, messageSk: sk }]);
  });

  it("tags the message with the conversation's active job", async () => {
    const h = setup();
    const { conversationId } = await userAndConversation(h);
    await h.store.claimConversation(conversationId, "J7K2Q9", START.toISOString());
    const res = await h.call("POST /conversations/{id}/messages", { params: { id: conversationId }, body: { text: "482193" } });
    expect(res.status).toBe(202);
    expect((await h.store.getMessage(conversationId, res.body.sk))?.jobId).toBe("J7K2Q9");
  });

  it("returns 502 when processing can't be started, but keeps the message and never logs its text", async () => {
    const h = setup();
    const { conversationId } = await userAndConversation(h);
    h.invoker.fail = true;
    const res = await h.call("POST /conversations/{id}/messages", {
      params: { id: conversationId },
      body: { text: "my consumer number is CN-778899" },
    });
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: "saved but could not start processing" });
    expect(await h.store.listMessages(conversationId)).toHaveLength(1);
    expect(h.log.lines.some((l) => l.level === "error" && l.message === "process invoke failed")).toBe(true);
    expect(h.log.text()).not.toContain("CN-778899");
  });

  it("404s for an unknown or malformed conversation id without saving or invoking", async () => {
    const h = setup();
    for (const id of [MISSING_ID, "not-a-uuid"]) {
      const res = await h.call("POST /conversations/{id}/messages", { params: { id }, body: { text: "hello" } });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "conversation not found" });
    }
    expect(h.invoker.calls).toHaveLength(0);
    expect(h.store.messages.size).toBe(0);
  });

  it("400s on blank, missing, too long or malformed text", async () => {
    const h = setup();
    const { conversationId } = await userAndConversation(h);
    const post = (opts: { body?: unknown; rawBody?: string }) =>
      h.call("POST /conversations/{id}/messages", { params: { id: conversationId }, ...opts });

    for (const body of [{ text: "   " }, {}, { text: 42 }, { text: "x".repeat(4001) }]) {
      const res = await post({ body });
      expect(res.status).toBe(400);
      expect(res.body.details[0].path).toBe("text");
    }
    const bad = await post({ rawBody: '{"text": "hi"' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: "invalid JSON body" });
    expect(h.invoker.calls).toHaveLength(0);
  });
});

describe("GET /conversations/{id}/messages", () => {
  async function withMessages() {
    const h = setup();
    const { conversationId } = await userAndConversation(h);
    const sks: string[] = [];
    const add = async (role: "user" | "assistant", text: string, attachments: string[] = []) => {
      h.clock.advance(1000);
      const sk = newSortKey(h.clock.now());
      await h.store.putMessage({ conversationId, sk, role, text, attachments, jobId: role === "assistant" ? "J7K2Q9" : null });
      sks.push(sk);
    };
    await add("user", "my bill is wrong");
    await add("assistant", "On it, opening the website now.");
    await add("assistant", "Done. Complaint number CMP-1. Screenshots for your records.", [
      "jobs/J7K2Q9/01A.png",
      "jobs/J7K2Q9/01B.jpg",
    ]);
    return { h, conversationId, sks };
  }

  it("lists messages in order with presigned attachments, createdAt and a cursor", async () => {
    const { h, conversationId, sks } = await withMessages();
    const res = await h.call("GET /conversations/{id}/messages", { params: { id: conversationId } });
    expect(res.status).toBe(200);
    expect(res.body.messages.map((m: { sk: string }) => m.sk)).toEqual(sks);
    expect(res.body.cursor).toBe(sks[2]);
    expect(res.body.messages[0]).toEqual({
      sk: sks[0],
      role: "user",
      text: "my bill is wrong",
      attachments: [],
      jobId: null,
      createdAt: new Date(START.getTime() + 1000).toISOString(),
    });
    expect(res.body.messages[2].attachments).toEqual([
      { key: "jobs/J7K2Q9/01A.png", url: "https://bucket.example/jobs/J7K2Q9/01A.png?X-Amz-Signature=sig" },
      { key: "jobs/J7K2Q9/01B.jpg", url: "https://bucket.example/jobs/J7K2Q9/01B.jpg?X-Amz-Signature=sig" },
    ]);
    expect(res.body.messages[2].jobId).toBe("J7K2Q9");
  });

  it("returns only messages after the cursor, and keeps the cursor when nothing is new", async () => {
    const { h, conversationId, sks } = await withMessages();
    const get = (after?: string) =>
      h.call("GET /conversations/{id}/messages", { params: { id: conversationId }, ...(after !== undefined ? { query: { after } } : {}) });

    const later = await get(sks[0]);
    expect(later.body.messages.map((m: { sk: string }) => m.sk)).toEqual(sks.slice(1));
    expect(later.body.cursor).toBe(sks[2]);

    const none = await get(sks[2]);
    expect(none.body).toEqual({ messages: [], cursor: sks[2] });

    const blank = await get("");
    expect(blank.body.messages).toHaveLength(3);
  });

  it("returns a null cursor for an empty conversation", async () => {
    const h = setup();
    const { conversationId } = await userAndConversation(h);
    const res = await h.call("GET /conversations/{id}/messages", { params: { id: conversationId } });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ messages: [], cursor: null });
  });

  it("pages 100 messages at a time", async () => {
    const h = setup();
    const { conversationId } = await userAndConversation(h);
    for (let i = 0; i < 105; i++) {
      h.clock.advance(10);
      await h.store.putMessage({ conversationId, sk: newSortKey(h.clock.now()), role: "user", text: `m${i}`, attachments: [], jobId: null });
    }
    const first = await h.call("GET /conversations/{id}/messages", { params: { id: conversationId } });
    expect(first.body.messages).toHaveLength(100);
    expect(first.body.cursor).toBe(first.body.messages[99].sk);
    const rest = await h.call("GET /conversations/{id}/messages", {
      params: { id: conversationId },
      query: { after: first.body.cursor },
    });
    expect(rest.body.messages.map((m: { text: string }) => m.text)).toEqual(["m100", "m101", "m102", "m103", "m104"]);
  });

  it("404s for an unknown conversation and 400s on an oversized cursor", async () => {
    const { h, conversationId } = await withMessages();
    const missing = await h.call("GET /conversations/{id}/messages", { params: { id: MISSING_ID } });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: "conversation not found" });

    const big = await h.call("GET /conversations/{id}/messages", {
      params: { id: conversationId },
      query: { after: "9".repeat(201) },
    });
    expect(big.status).toBe(400);
    expect(big.body.details).toEqual([{ path: "after", message: expect.stringContaining("200") }]);
  });
});
