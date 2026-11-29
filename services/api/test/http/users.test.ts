import { describe, expect, it } from "vitest";
import { START, setup } from "./helpers.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MISSING_USER = "0d7d3c39-1111-4222-8333-444455556666";

describe("POST /users", () => {
  it("creates a user with a normalized profile and returns only the id", async () => {
    const h = setup();
    const res = await h.call("POST /users", {
      body: { profile: { "Full Name": "Asha Rao", mobile: "9876504821", city: "  " } },
    });
    expect(res.status).toBe(201);
    expect(res.headers["content-type"]).toBe("application/json");
    expect(res.body).toEqual({ userId: expect.stringMatching(UUID) });
    expect(h.store.users.get(res.body.userId)).toEqual({
      userId: res.body.userId,
      profile: { full_name: "Asha Rao", mobile: "9876504821" },
      createdAt: START.toISOString(),
    });
  });

  it("uses deps.newId when given", async () => {
    const h = setup({ newId: () => "0d7d3c39-aaaa-4bbb-8ccc-dddddddddddd" });
    const res = await h.call("POST /users", { body: {} });
    expect(res.body).toEqual({ userId: "0d7d3c39-aaaa-4bbb-8ccc-dddddddddddd" });
  });

  it("accepts a missing body as an empty profile", async () => {
    const h = setup();
    const res = await h.call("POST /users");
    expect(res.status).toBe(201);
    expect(h.store.users.get(res.body.userId)?.profile).toEqual({});
  });

  it("accepts a base64-encoded body", async () => {
    const h = setup();
    const res = await h.call("POST /users", { body: { profile: { full_name: "Asha" } }, base64: true });
    expect(res.status).toBe(201);
    expect(h.store.users.get(res.body.userId)?.profile).toEqual({ full_name: "Asha" });
  });

  it("rejects vault-only fields with the schema's message, without storing anything", async () => {
    const h = setup();
    const res = await h.call("POST /users", { body: { profile: { full_name: "Asha", aadhaar: "123412341234" } } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid request");
    expect(res.body.details).toEqual([
      { path: "profile.aadhaar", message: expect.stringContaining("is an ID field (aadhaar) and is never stored") },
    ]);
    expect(res.raw).not.toContain("123412341234");
    expect(h.store.users.size).toBe(0);
  });

  it("reports schema errors by path and rule, without echoing values", async () => {
    const h = setup();
    const res = await h.call("POST /users", { body: { profile: { mobile: 9876504821 } } });
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual([{ path: "profile.mobile", message: expect.stringContaining("expected string") }]);
    expect(res.raw).not.toContain("9876504821");

    const long = await h.call("POST /users", { body: { profile: { address: `secret-${"x".repeat(600)}` } } });
    expect(long.status).toBe(400);
    expect(long.raw).not.toContain("secret-");
  });

  it("rejects malformed JSON without quoting it", async () => {
    const h = setup();
    const res = await h.call("POST /users", { rawBody: '{"profile": {"mobile": "98765' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "invalid JSON body" });
    expect(res.raw).not.toContain("98765");
  });

  it("rejects a body that isn't an object", async () => {
    const h = setup();
    const res = await h.call("POST /users", { body: ["full_name"] });
    expect(res.status).toBe(400);
    expect(res.body.details[0]).toMatchObject({ path: "" });
  });
});

describe("PUT /users/{userId}/profile", () => {
  async function withUser() {
    const h = setup();
    const created = await h.call("POST /users", {
      body: { profile: { full_name: "Asha Rao", mobile: "9876504821", city: "Pune" } },
    });
    return { h, userId: created.body.userId as string };
  }

  it("sets and removes fields and returns sorted field names only", async () => {
    const { h, userId } = await withUser();
    const res = await h.call("PUT /users/{userId}/profile", {
      params: { userId },
      body: { profile: { "Consumer Number": "CN-778899", city: null, mobile: "" } },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId, profileFields: ["consumer_number", "full_name"] });
    expect(res.raw).not.toContain("CN-778899");
    expect(res.raw).not.toContain("Asha Rao");
    expect(h.store.users.get(userId)?.profile).toEqual({ full_name: "Asha Rao", consumer_number: "CN-778899" });
  });

  it("404s for an unknown user or a malformed id", async () => {
    const { h } = await withUser();
    const missing = await h.call("PUT /users/{userId}/profile", {
      params: { userId: MISSING_USER },
      body: { profile: { city: "Pune" } },
    });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: "user not found" });

    const malformed = await h.call("PUT /users/{userId}/profile", {
      params: { userId: "LOCK#instinct" },
      body: { profile: { city: "Pune" } },
    });
    expect(malformed.status).toBe(404);
    expect(malformed.body).toEqual({ error: "user not found" });
  });

  it("rejects vault-only fields (including variants) and leaves the profile alone", async () => {
    const { h, userId } = await withUser();
    const res = await h.call("PUT /users/{userId}/profile", {
      params: { userId },
      body: { profile: { "PAN Card": "ABCDE1234F", city: "Mumbai" } },
    });
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual([
      { path: "profile.PAN Card", message: expect.stringContaining("is an ID field (pan) and is never stored") },
    ]);
    expect(res.raw).not.toContain("ABCDE1234F");
    expect(h.store.users.get(userId)?.profile.city).toBe("Pune");
  });

  it("rejects an empty patch and malformed JSON", async () => {
    const { h, userId } = await withUser();
    const empty = await h.call("PUT /users/{userId}/profile", { params: { userId }, body: { profile: {} } });
    expect(empty.status).toBe(400);
    expect(empty.body.details).toEqual([{ path: "profile", message: "profile must have at least one field" }]);

    const bad = await h.call("PUT /users/{userId}/profile", { params: { userId }, rawBody: "not json" });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: "invalid JSON body" });
  });
});
