// Run from the repository root: npx vitest run web/src
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpApi, requestHeaders } from "./api";
import { ApiError } from "./types";

function stubFetch(status: number, body: unknown) {
  const fn = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe("HttpApi headers", () => {
  it("sends no x-api-key header at all for a guest (empty key)", async () => {
    const fetch = stubFetch(200, { userId: "u1" });
    await new HttpApi("https://api.example.test/", "").createUser({});
    const headers = fetch.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain("x-api-key");
    expect(fetch.mock.calls[0]![0]).toBe("https://api.example.test/users");
  });

  it("treats a whitespace-only key as no key", () => {
    expect(requestHeaders("   ")).not.toHaveProperty("x-api-key");
  });

  it("sends the owner's key", async () => {
    const fetch = stubFetch(200, { userId: "u1" });
    await new HttpApi("https://api.example.test", "owner-key").createUser({});
    expect((fetch.mock.calls[0]![1]!.headers as Record<string, string>)["x-api-key"]).toBe("owner-key");
  });
});

describe("HttpApi errors", () => {
  it("surfaces 429 rate limited as an ApiError the UI can recognise", async () => {
    stubFetch(429, { error: "rate limited" });
    const err = await new HttpApi("https://api.example.test", "").postMessage("c1", "hi").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(429);
    expect((err as ApiError).body?.error).toBe("rate limited");
  });

  it("ping with a wrong owner key fails with 401 (never quietly treated as a guest)", async () => {
    stubFetch(401, { error: "unauthorized" });
    const err = await new HttpApi("https://api.example.test", "wrong").ping().catch((e: unknown) => e);
    expect((err as ApiError).status).toBe(401);
  });
});
