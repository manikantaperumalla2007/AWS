// Public guest mode over HTTP (docs/GUEST-MODE.md): no key = guest, limited to
// guest records and daily quotas; a wrong key is still 401; owners unchanged.

import { GUEST_LIMITS } from "@govagent/shared";
import { describe, expect, it, vi } from "vitest";
import { DEDUP_JOB_ID, QUOTA_JOB_ID } from "../../src/lib/ports.js";
import { API_KEY, sampleJob, setup, type Harness, type RequestOptions } from "./helpers.js";

const IP = "203.0.113.1"; // the helpers' default sourceIp
const GUEST: RequestOptions = { apiKey: null };
const RATE_LIMITED = { error: "rate limited" };

async function guestUserAndConversation(h: Harness, opts: RequestOptions = {}) {
  const user = await h.call("POST /users", { ...GUEST, ...opts, body: { profile: { city: "Pune" } } });
  const conv = await h.call("POST /conversations", { ...GUEST, ...opts, body: { userId: user.body.userId } });
  return { userId: user.body.userId as string, conversationId: conv.body.conversationId as string };
}

async function ownerUserAndConversation(h: Harness) {
  const user = await h.call("POST /users", { body: { profile: { full_name: "Asha Rao" } } });
  const conv = await h.call("POST /conversations", { body: { userId: user.body.userId } });
  return { userId: user.body.userId as string, conversationId: conv.body.conversationId as string };
}

/** Uses up `n` units of a quota counter directly in the store. */
async function fillQuota(h: Harness, key: string, n: number) {
  for (let i = 0; i < n; i++) await h.store.consumeQuota(key, n, "2026-11-29T10:00:00.000Z");
}

describe("who is calling", () => {
  it("a wrong key is 401, never a silent downgrade to guest", async () => {
    const h = setup();
    const res = await h.call("POST /users", { apiKey: "typo-of-the-key", body: { profile: {} } });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
    expect(h.store.users.size).toBe(0);
  });

  it("guests never load the key; owners still do", async () => {
    const getApiKey = vi.fn(async () => API_KEY);
    const h = setup({ getApiKey });
    await h.call("POST /users", { ...GUEST, body: { profile: {} } });
    expect(getApiKey).not.toHaveBeenCalled();
    await h.call("POST /users", { body: { profile: {} } });
    expect(getApiKey).toHaveBeenCalledTimes(1);
  });

  it("the access log marks guest requests and never holds the IP", async () => {
    const h = setup();
    await guestUserAndConversation(h);
    await h.call("POST /users", { body: { profile: {} } });
    const lines = h.log.lines.filter((l) => l.message === "api request");
    expect(lines.map((l) => l.data?.["guest"])).toEqual([true, true, undefined]);
    expect(h.log.text()).not.toContain(IP);
  });
});

describe("users and conversations", () => {
  it("guests create guest users and conversations; owners' records carry no guest flag", async () => {
    const h = setup();
    const guest = await guestUserAndConversation(h);
    const owner = await ownerUserAndConversation(h);
    expect(h.store.users.get(guest.userId)?.guest).toBe(true);
    expect(h.store.conversations.get(guest.conversationId)?.guest).toBe(true);
    expect(h.store.users.get(owner.userId)).not.toHaveProperty("guest");
    expect(h.store.conversations.get(owner.conversationId)).not.toHaveProperty("guest");
  });

  it("a guest may change a guest user's profile, not an owner's (404, unchanged)", async () => {
    const h = setup();
    const guest = await guestUserAndConversation(h);
    const owner = await ownerUserAndConversation(h);
    const ok = await h.call("PUT /users/{userId}/profile", { ...GUEST, params: { userId: guest.userId }, body: { profile: { city: "Nashik" } } });
    expect(ok.status).toBe(200);
    const res = await h.call("PUT /users/{userId}/profile", { ...GUEST, params: { userId: owner.userId }, body: { profile: { full_name: "X" } } });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "user not found" });
    expect(h.store.users.get(owner.userId)?.profile).toEqual({ full_name: "Asha Rao" });
  });

  it("a guest can't open a conversation for an owner's user", async () => {
    const h = setup();
    const owner = await ownerUserAndConversation(h);
    const res = await h.call("POST /conversations", { ...GUEST, body: { userId: owner.userId } });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "user not found" });
    expect(h.store.conversations.size).toBe(1);
  });

  it("owners can use guest records (support)", async () => {
    const h = setup();
    const guest = await guestUserAndConversation(h);
    expect((await h.call("PUT /users/{userId}/profile", { params: { userId: guest.userId }, body: { profile: { a: "b" } } })).status).toBe(200);
    expect((await h.call("POST /conversations", { body: { userId: guest.userId } })).status).toBe(201);
    expect((await h.call("GET /conversations/{id}/messages", { params: { id: guest.conversationId } })).status).toBe(200);
  });
});

describe("messages", () => {
  it("a guest message is saved and handed on with the caller's IP", async () => {
    const h = setup();
    const { conversationId } = await guestUserAndConversation(h);
    const res = await h.call("POST /conversations/{id}/messages", { ...GUEST, params: { id: conversationId }, body: { text: "helpline number?" } });
    expect(res.status).toBe(202);
    expect(h.invoker.calls).toEqual([{ conversationId, messageSk: res.body.sk, guestIp: IP }]);
    expect(res.raw).not.toContain(IP);
  });

  it("an owner message is handed on exactly as before, with no guestIp", async () => {
    const h = setup();
    const { conversationId } = await ownerUserAndConversation(h);
    const res = await h.call("POST /conversations/{id}/messages", { params: { id: conversationId }, body: { text: "hi" } });
    expect(h.invoker.calls).toEqual([{ conversationId, messageSk: res.body.sk }]);
  });

  it("a guest can neither post to nor read an owner's conversation", async () => {
    const h = setup();
    const owner = await ownerUserAndConversation(h);
    const post = await h.call("POST /conversations/{id}/messages", { ...GUEST, params: { id: owner.conversationId }, body: { text: "hi" } });
    expect(post.status).toBe(404);
    expect(post.body).toEqual({ error: "conversation not found" });
    const list = await h.call("GET /conversations/{id}/messages", { ...GUEST, params: { id: owner.conversationId } });
    expect(list.status).toBe(404);
    expect(list.body).toEqual({ error: "conversation not found" });
    expect(h.store.messages.size).toBe(0);
    expect(h.invoker.calls).toEqual([]);
    // Nothing was counted for a refused request either.
    expect(await h.store.listEvents(QUOTA_JOB_ID)).toEqual([]);
  });

  it("a guest reads its own guest conversation", async () => {
    const h = setup();
    const { conversationId } = await guestUserAndConversation(h);
    const res = await h.call("GET /conversations/{id}/messages", { ...GUEST, params: { id: conversationId } });
    expect(res.status).toBe(200);
  });
});

describe("jobs", () => {
  const guestJob = () => sampleJob({ jobId: "JGUES7", guest: true });

  const OWN = { conversationId: "c0ffee00-0000-4000-8000-000000000001" }; // sampleJob's conversation

  it("a guest reads a guest job and its events when it names the job's conversation", async () => {
    const h = setup();
    await h.store.createJob(guestJob());
    expect((await h.call("GET /jobs/{jobId}", { ...GUEST, params: { jobId: "JGUES7" }, query: OWN })).status).toBe(200);
    expect((await h.call("GET /jobs/{jobId}/events", { ...GUEST, params: { jobId: "JGUES7" }, query: OWN })).status).toBe(200);
  });

  it.each([
    ["no conversationId", undefined],
    ["another conversation's id", { conversationId: "c0ffee00-0000-4000-8000-000000000002" }],
  ])("job ids are short and guessable: with %s a guest gets 404 on another guest's job", async (_label, query) => {
    const h = setup();
    await h.store.createJob(guestJob());
    for (const route of ["GET /jobs/{jobId}", "GET /jobs/{jobId}/events"]) {
      const res = await h.call(route, { ...GUEST, params: { jobId: "JGUES7" }, ...(query ? { query } : {}) });
      expect(res.status, route).toBe(404);
      expect(res.raw, route).toBe('{"error":"job not found"}');
    }
  });

  it.each(["J7K2Q9", "PING00", "UNASSIGNED", DEDUP_JOB_ID, QUOTA_JOB_ID])(
    "%s: a guest gets exactly 404 job not found, on the job and its events",
    async (jobId) => {
      const h = setup();
      await h.store.createJob(sampleJob()); // J7K2Q9: an owner's job
      await h.store.putEvent({ jobId: "UNASSIGNED", sk: "2026-11-29T10:00:00.000Z#01", from: "system", kind: "IGNORED", text: "[not stored]", meta: {} });
      await h.store.consumeQuota("2026-11-29#ip#203.0.113.1#messages", 40, "2026-11-29T10:00:00.000Z");
      for (const route of ["GET /jobs/{jobId}", "GET /jobs/{jobId}/events"]) {
        const res = await h.call(route, { ...GUEST, params: { jobId } });
        expect(res.status, route).toBe(404);
        expect(res.raw, route).toBe('{"error":"job not found"}');
      }
    },
  );

  it("owners read every job (guest ones too) and UNASSIGNED events, but never the QUOTA counters", async () => {
    const h = setup();
    await h.store.createJob(guestJob());
    await h.store.consumeQuota("2026-11-29#ip#203.0.113.1#messages", 40, "2026-11-29T10:00:00.000Z");
    expect((await h.call("GET /jobs/{jobId}", { params: { jobId: "JGUES7" } })).status).toBe(200);
    expect((await h.call("GET /jobs/{jobId}/events", { params: { jobId: "UNASSIGNED" } })).status).toBe(200);
    for (const route of ["GET /jobs/{jobId}", "GET /jobs/{jobId}/events"]) {
      const res = await h.call(route, { params: { jobId: QUOTA_JOB_ID } });
      expect(res.status, route).toBe(404);
      expect(res.raw).not.toContain(IP);
    }
  });
});

describe("guest rate limits (429, nothing saved, nothing invoked)", () => {
  it("messages: 40 per IP per day, then 429; another IP is still served", async () => {
    const h = setup();
    const { conversationId } = await guestUserAndConversation(h);
    const post = (opts: RequestOptions = {}) =>
      h.call("POST /conversations/{id}/messages", { ...GUEST, ...opts, params: { id: conversationId }, body: { text: "hi" } });
    for (let i = 0; i < GUEST_LIMITS.messages.perIp; i++) expect((await post()).status).toBe(202);
    const res = await post();
    expect(res.status).toBe(429);
    expect(res.body).toEqual(RATE_LIMITED);
    expect(h.store.messages.get(conversationId)).toHaveLength(GUEST_LIMITS.messages.perIp);
    expect(h.invoker.calls).toHaveLength(GUEST_LIMITS.messages.perIp);
    expect((await post({ sourceIp: "198.51.100.9" })).status).toBe(202);
    expect(h.log.text()).not.toContain(IP);
    expect(h.log.lines.some((l) => l.message === "guest rate limited" && l.data?.["what"] === "messages")).toBe(true);
  });

  it("messages: the all-guests limit stops every IP", async () => {
    const h = setup();
    const { conversationId } = await guestUserAndConversation(h);
    await fillQuota(h, "2026-11-29#all#messages", GUEST_LIMITS.messages.all);
    const res = await h.call("POST /conversations/{id}/messages", { ...GUEST, params: { id: conversationId }, body: { text: "hi" } });
    expect(res.status).toBe(429);
    expect(res.body).toEqual(RATE_LIMITED);
    expect(h.store.messages.size).toBe(0);
    expect(h.invoker.calls).toEqual([]);
  });

  it("users: 10 per IP, then 429 and no user", async () => {
    const h = setup();
    for (let i = 0; i < GUEST_LIMITS.users.perIp; i++) {
      expect((await h.call("POST /users", { ...GUEST, body: { profile: {} } })).status).toBe(201);
    }
    const res = await h.call("POST /users", { ...GUEST, body: { profile: {} } });
    expect(res.status).toBe(429);
    expect(res.body).toEqual(RATE_LIMITED);
    expect(h.store.users.size).toBe(GUEST_LIMITS.users.perIp);
  });

  it("users: the all-guests limit", async () => {
    const h = setup();
    await fillQuota(h, "2026-11-29#all#users", GUEST_LIMITS.users.all);
    expect((await h.call("POST /users", { ...GUEST, body: { profile: {} } })).status).toBe(429);
    expect(h.store.users.size).toBe(0);
  });

  it("conversations: 20 per IP and the all-guests limit", async () => {
    const h = setup();
    const user = await h.call("POST /users", { ...GUEST, body: { profile: {} } });
    const open = (opts: RequestOptions = {}) => h.call("POST /conversations", { ...GUEST, ...opts, body: { userId: user.body.userId } });
    for (let i = 0; i < GUEST_LIMITS.conversations.perIp; i++) expect((await open()).status).toBe(201);
    expect((await open()).status).toBe(429);
    expect(h.store.conversations.size).toBe(GUEST_LIMITS.conversations.perIp);

    await fillQuota(h, "2026-11-29#all#conversations", GUEST_LIMITS.conversations.all);
    expect((await open({ sourceIp: "198.51.100.9" })).status).toBe(429);
    expect(h.store.conversations.size).toBe(GUEST_LIMITS.conversations.perIp);
  });

  it("a caller stopped by its own IP limit takes nothing from the all-guests quota", async () => {
    const h = setup();
    await fillQuota(h, "2026-11-29#ip#203.0.113.1#users", GUEST_LIMITS.users.perIp);
    for (let i = 0; i < 5; i++) await h.call("POST /users", { ...GUEST, body: { profile: {} } });
    expect((await h.store.listEvents(QUOTA_JOB_ID)).map((q) => q.sk)).toEqual(["2026-11-29#ip#203.0.113.1#users"]);
  });

  it("an invalid request is refused before the quota is touched", async () => {
    const h = setup();
    expect((await h.call("POST /users", { ...GUEST, body: { profile: { aadhaar: "1" } } })).status).toBe(400);
    expect(await h.store.listEvents(QUOTA_JOB_ID)).toEqual([]);
  });

  it("counts per UTC day: tomorrow the limit starts again", async () => {
    const h = setup();
    await fillQuota(h, "2026-11-29#ip#203.0.113.1#users", GUEST_LIMITS.users.perIp);
    expect((await h.call("POST /users", { ...GUEST, body: { profile: {} } })).status).toBe(429);
    h.clock.advance(24 * 60 * 60_000);
    expect((await h.call("POST /users", { ...GUEST, body: { profile: {} } })).status).toBe(201);
  });

  it("counts IPv6 callers per /64, and callers with no IP together", async () => {
    const h = setup();
    await fillQuota(h, "2026-11-29#ip#2001:db8:1:2::/64#users", GUEST_LIMITS.users.perIp);
    const res = await h.call("POST /users", { ...GUEST, sourceIp: "2001:db8:1:2:aaaa::7", body: { profile: {} } });
    expect(res.status).toBe(429);
    await fillQuota(h, "2026-11-29#ip#unknown#users", GUEST_LIMITS.users.perIp);
    expect((await h.call("POST /users", { ...GUEST, sourceIp: null, body: { profile: {} } })).status).toBe(429);
  });

  it("owners are never counted or limited", async () => {
    const h = setup();
    await fillQuota(h, "2026-11-29#all#users", GUEST_LIMITS.users.all);
    await fillQuota(h, "2026-11-29#all#messages", GUEST_LIMITS.messages.all);
    const before = await h.store.listEvents(QUOTA_JOB_ID);
    const { conversationId } = await ownerUserAndConversation(h);
    for (let i = 0; i < 3; i++) {
      expect((await h.call("POST /conversations/{id}/messages", { params: { id: conversationId }, body: { text: "hi" } })).status).toBe(202);
    }
    expect(await h.store.listEvents(QUOTA_JOB_ID)).toEqual(before);
  });
});
