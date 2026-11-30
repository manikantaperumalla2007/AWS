import { afterEach, describe, expect, it, vi } from "vitest";
import { handler } from "../../src/handlers/api.js";
import { makeEvent, setup, userAndConversation } from "./helpers.js";

describe("unexpected errors", () => {
  it("answer 500 with a generic body and log the error name, never the request body", async () => {
    const h = setup();
    h.store.putUser = async () => {
      throw new Error("ProvisionedThroughputExceededException");
    };
    const res = await h.call("POST /users", { body: { profile: { full_name: "Asha Rao", mobile: "9876504821" } } });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "internal error" });
    expect(res.headers["content-type"]).toBe("application/json");
    const failure = h.log.lines.find((l) => l.message === "api request failed");
    expect(failure?.data).toMatchObject({ routeKey: "POST /users", error: "Error" });
    expect(h.log.text()).not.toContain("Asha Rao");
    expect(h.log.text()).not.toContain("9876504821");
  });

  it("a presigning failure is a 500 too", async () => {
    const h = setup();
    const { conversationId } = await userAndConversation(h);
    await h.store.putMessage({ conversationId, sk: "2026-11-29T10:00:00.000Z#01", role: "assistant", text: "done", attachments: ["jobs/J7K2Q9/a.png"], jobId: null });
    h.presigner.url = async () => {
      throw new Error("CredentialsProviderError");
    };
    const res = await h.call("GET /conversations/{id}/messages", { params: { id: conversationId } });
    expect(res.status).toBe(500);
  });

  it("a ConflictError from the store (id already taken) becomes 409", async () => {
    const h = setup({ newId: () => "0d7d3c39-aaaa-4bbb-8ccc-dddddddddddd" });
    expect((await h.call("POST /users", { body: {} })).status).toBe(201);
    const again = await h.call("POST /users", { body: {} });
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "already exists" });
  });
});

describe("access log", () => {
  it("records route, status and request id only", async () => {
    const h = setup();
    const { conversationId } = await userAndConversation(h);
    await h.call("POST /conversations/{id}/messages", { params: { id: conversationId }, body: { text: "OTP is 482193" } });
    const lines = h.log.lines.filter((l) => l.message === "api request");
    expect(lines.map((l) => [l.data?.["routeKey"], l.data?.["status"]])).toEqual([
      ["POST /users", 201],
      ["POST /conversations", 201],
      ["POST /conversations/{id}/messages", 202],
    ]);
    expect(lines[0]?.data).toEqual({ routeKey: "POST /users", status: 201, ms: expect.any(Number), requestId: "req-1" });
    expect(h.log.text()).not.toContain("482193");
    expect(h.log.text()).not.toContain("Asha Rao");
  });
});

describe("api Lambda handler", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("answers JSON 500 when its environment is incomplete, then builds once env is set", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("PROCESS_FUNCTION_NAME", "");
    const broken = await handler(makeEvent("POST /users", { apiKey: null }));
    expect(broken.statusCode).toBe(500);
    expect(JSON.parse(broken.body ?? "")).toEqual({ error: "internal error" });

    for (const [name, value] of Object.entries({
      TABLE_USERS: "govagent-users",
      TABLE_CONVERSATIONS: "govagent-conversations",
      TABLE_MESSAGES: "govagent-messages",
      TABLE_JOBS: "govagent-jobs",
      TABLE_JOB_EVENTS: "govagent-job-events",
      TABLE_SITES: "govagent-sites",
      PROCESS_FUNCTION_NAME: "govagent-process",
      SCREENSHOT_BUCKET: "govagent-screenshots-test",
      AWS_REGION: "ap-south-1",
    })) {
      vi.stubEnv(name, value);
    }
    // A guest on a route that doesn't exist: answered by the built app before any AWS call.
    const res = await handler(makeEvent("GET /nowhere", { apiKey: null }));
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body ?? "")).toEqual({ error: "not found" });
  });
});
