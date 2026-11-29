import { describe, expect, it } from "vitest";
import { ApiClient, ApiError } from "../lib/api-client.js";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(status: number, body: unknown) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? "GET",
      headers: init?.headers as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { impl, calls };
}

describe("ApiClient", () => {
  it("sends the API key header and JSON body to the right route", async () => {
    const f = fakeFetch(201, { userId: "u1" });
    const api = new ApiClient("https://api.example.com/", "secret-key", f.impl);
    expect(await api.createUser({ full_name: "Test User" })).toEqual({ userId: "u1" });
    expect(f.calls[0]).toEqual({
      url: "https://api.example.com/users",
      method: "POST",
      headers: { "x-api-key": "secret-key", accept: "application/json", "content-type": "application/json" },
      body: { profile: { full_name: "Test User" } },
    });
  });

  it("builds every route with encoded ids and the ?after= cursor", async () => {
    const f = fakeFetch(200, {});
    const api = new ApiClient("https://api.example.com", "k", f.impl);
    await api.updateProfile("u1", { city: "X", pincode: null });
    await api.createConversation("u1");
    await api.postMessage("c1", "hello");
    await api.listMessages("c1");
    await api.listMessages("c1", "2026-11-29T09:00:00.000Z#01J");
    await api.getJob("J7K2Q9");
    await api.listJobEvents("J7K2Q9", "a/b");
    expect(f.calls.map((c) => `${c.method} ${c.url.replace("https://api.example.com", "")}`)).toEqual([
      "PUT /users/u1/profile",
      "POST /conversations",
      "POST /conversations/c1/messages",
      "GET /conversations/c1/messages",
      "GET /conversations/c1/messages?after=2026-11-29T09%3A00%3A00.000Z%2301J",
      "GET /jobs/J7K2Q9",
      "GET /jobs/J7K2Q9/events?after=a%2Fb",
    ]);
    expect(f.calls[0]!.body).toEqual({ profile: { city: "X", pincode: null } });
    expect(f.calls[2]!.body).toEqual({ text: "hello" });
    expect(f.calls[3]!.headers["content-type"]).toBeUndefined();
  });

  it("turns error responses into ApiError without the API key in the message", async () => {
    const f = fakeFetch(404, { error: "conversation not found", details: { id: "c1" } });
    const api = new ApiClient("https://api.example.com", "secret-key", f.impl);
    const err = await api.listMessages("c1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, details: { id: "c1" } });
    expect((err as Error).message).toBe("GET /conversations/c1/messages -> 404: conversation not found");
    expect((err as Error).message).not.toContain("secret-key");

    const html = fakeFetch(502, "<html>Bad Gateway</html>");
    const err2 = await new ApiClient("https://x", "k", html.impl).getJob("J1").catch((e: unknown) => e);
    expect((err2 as ApiError).message).toBe("GET /jobs/J1 -> 502: <html>Bad Gateway</html>");
  });
});
