import { describe, expect, it, vi } from "vitest";
import { apiKeyMatches, headerValue } from "../../src/http/auth.js";
import { API_KEY, ROUTE_KEYS, setup } from "./helpers.js";

describe("apiKeyMatches", () => {
  it("accepts the same key and rejects others, whatever their length", () => {
    expect(apiKeyMatches(API_KEY, API_KEY)).toBe(true);
    expect(apiKeyMatches("wrong", API_KEY)).toBe(false);
    expect(apiKeyMatches(API_KEY.slice(0, -1), API_KEY)).toBe(false);
    expect(apiKeyMatches(`${API_KEY}x`, API_KEY)).toBe(false);
    expect(apiKeyMatches("", API_KEY)).toBe(false);
  });

  it("ignores surrounding whitespace (e.g. a trailing newline in the stored value)", () => {
    expect(apiKeyMatches(API_KEY, `${API_KEY}\n`)).toBe(true);
  });
});

describe("headerValue", () => {
  it("finds a header whatever its case", () => {
    expect(headerValue({ "x-api-key": "a" }, "x-api-key")).toBe("a");
    expect(headerValue({ "X-Api-Key": "b" }, "x-api-key")).toBe("b");
    expect(headerValue({}, "x-api-key")).toBeUndefined();
    expect(headerValue(undefined, "x-api-key")).toBeUndefined();
  });
});

describe("x-api-key on every route", () => {
  // Public guest mode (docs/GUEST-MODE.md): no key is a guest, never a 401.
  it.each(ROUTE_KEYS)("%s: missing key -> served as a guest, without loading the key", async (routeKey) => {
    const getApiKey = vi.fn(async () => API_KEY);
    const h = setup({ getApiKey });
    const res = await h.call(routeKey, { apiKey: null, params: { userId: "x", id: "x", jobId: "J7K2Q9" } });
    expect(res.status).not.toBe(401);
    expect(res.status).toBeLessThan(500);
    expect(getApiKey).not.toHaveBeenCalled();
  });

  it.each(ROUTE_KEYS)("%s: wrong key -> 401", async (routeKey) => {
    const h = setup();
    const res = await h.call(routeKey, { apiKey: "not-the-key", params: { userId: "x", id: "x", jobId: "J7K2Q9" } });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
  });

  it.each(ROUTE_KEYS)("%s: right key gets past auth", async (routeKey) => {
    const h = setup();
    const res = await h.call(routeKey, { params: { userId: "x", id: "x", jobId: "J7K2Q9" } });
    expect(res.status).not.toBe(401);
  });

  it("treats an empty or blank header as a guest, without loading the key", async () => {
    const getApiKey = vi.fn(async () => API_KEY);
    const h = setup({ getApiKey });
    expect((await h.call("POST /users", { apiKey: "", body: { profile: {} } })).status).toBe(201);
    expect((await h.call("POST /users", { apiKey: "   ", body: { profile: {} } })).status).toBe(201);
    expect([...h.store.users.values()].map((u) => u.guest)).toEqual([true, true]);
    expect(getApiKey).not.toHaveBeenCalled();
  });

  it("checks a wrong key before routing, so unknown routes don't reveal themselves", async () => {
    const h = setup();
    expect((await h.call("DELETE /users/{userId}", { apiKey: "not-the-key" })).status).toBe(401);
    const res = await h.call("DELETE /users/{userId}");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not found" });
    expect(res.headers["content-type"]).toBe("application/json");
  });

  it("answers 500 when the key can't be loaded, without details", async () => {
    const h = setup({ getApiKey: async () => Promise.reject(new Error("ParameterNotFound")) });
    const res = await h.call("POST /users", { body: { profile: {} } });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "internal error" });
    expect(h.store.users.size).toBe(0);
    expect(h.log.lines.some((l) => l.level === "error" && l.message === "api key unavailable")).toBe(true);
  });

  it("treats an empty stored key as a server error, never as a match", async () => {
    const h = setup({ getApiKey: async () => "  " });
    const res = await h.call("POST /users", { apiKey: "anything" });
    expect(res.status).toBe(500);
    expect(h.store.users.size).toBe(0);
  });

  it("never logs the key or the header value", async () => {
    const h = setup();
    await h.call("POST /users", { body: { profile: {} } });
    await h.call("POST /users", { apiKey: "attacker-guess-123" });
    const logged = h.log.text();
    expect(logged).not.toContain(API_KEY);
    expect(logged).not.toContain("attacker-guess-123");
    expect(logged).not.toContain("x-api-key");
  });
});
