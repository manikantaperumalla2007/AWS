import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  GeminiLlmClient,
  LlmError,
  LlmJsonError,
  RETRY_INSTRUCTION,
  callJson,
  createLlmClient,
  parseJsonOutput,
  routerLlmConfigFromEnv,
  stripCodeFences,
  type LlmClient,
  type LlmRequest,
  type LlmResponse,
} from "../src/llm/index.js";
import { SupervisorOutputSchema } from "../src/schemas.js";

/** Fake client that returns queued responses and records requests. */
function fakeClient(...responses: Array<string | LlmResponse>) {
  const requests: LlmRequest[] = [];
  const client: LlmClient = {
    provider: "gemini",
    modelId: "fake",
    complete: async (req) => {
      requests.push(structuredClone(req));
      const next = responses.shift();
      if (next === undefined) throw new Error("no more fake responses");
      return typeof next === "string" ? { text: next } : next;
    },
  };
  return { client, requests };
}

const Schema = z.object({ ok: z.boolean() });

describe("stripCodeFences", () => {
  it.each([
    ['```json\n{"ok":true}\n```', '{"ok":true}'],
    ['```\n{"ok":true}\n```', '{"ok":true}'],
    ['  ```JSON {"ok":true}```  ', '{"ok":true}'],
    ['{"ok":true}', '{"ok":true}'],
  ])("%j", (input, out) => {
    expect(stripCodeFences(input)).toBe(out);
  });
});

describe("parseJsonOutput", () => {
  it("parses fenced JSON", () => {
    expect(parseJsonOutput('```json\n{"ok": true}\n```', Schema)).toEqual({ ok: true, data: { ok: true } });
  });

  it("falls back to the first object when there is chatter around it", () => {
    expect(parseJsonOutput('Sure! {"ok": false} Hope that helps', Schema)).toEqual({ ok: true, data: { ok: false } });
  });

  it("reports JSON syntax errors", () => {
    const r = parseJsonOutput("{ok: true}", Schema);
    expect(r.ok).toBe(false);
  });

  it("reports schema errors on one line", () => {
    const r = parseJsonOutput('{"ok":"yes"}', Schema);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatch(/ok/);
      expect(r.error).not.toContain("\n");
    }
  });
});

describe("callJson", () => {
  it("returns on the first valid answer, at temperature 0.2 in JSON mode", async () => {
    const { client, requests } = fakeClient('```json\n{"ok":true}\n```');
    const r = await callJson(client, { system: "sys", input: "in", schema: Schema });
    expect(r).toMatchObject({ data: { ok: true }, attempts: 1 });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      system: "sys",
      messages: [{ role: "user", text: "in" }],
      temperature: 0.2,
      json: true,
    });
  });

  it("retries once with the PRD retry message, keeping the bad answer in context", async () => {
    const { client, requests } = fakeClient("not json", '{"ok":true}');
    const r = await callJson(client, { system: "sys", input: "in", schema: Schema });
    expect(r.attempts).toBe(2);
    expect(r.raw).toEqual(["not json", '{"ok":true}']);
    const retry = requests[1]!.messages;
    expect(retry).toHaveLength(3);
    expect(retry[1]).toEqual({ role: "assistant", text: "not json" });
    expect(retry[2]!.role).toBe("user");
    expect(retry[2]!.text).toMatch(/^Your last output was invalid JSON: .+\. Return only valid JSON\.$/);
  });

  it("retries on a schema violation too", async () => {
    const { client, requests } = fakeClient('{"action":"ask_user"}', '{"action":"ask_user","to_user":"Which?"}');
    const r = await callJson(client, { system: "s", input: "i", schema: SupervisorOutputSchema });
    expect(r.data.to_user).toBe("Which?");
    expect(requests[1]!.messages[2]!.text).toContain("to_user is required");
  });

  it("says when the output was cut off", async () => {
    const { client, requests } = fakeClient({ text: '{"ok":', stopReason: "MAX_TOKENS" }, '{"ok":true}');
    await callJson(client, { system: "s", input: "i", schema: Schema });
    expect(requests[1]!.messages[2]!.text).toContain("cut off at the token limit");
  });

  it("stands in for an empty first answer so the retry is valid", async () => {
    const { client, requests } = fakeClient("", '{"ok":true}');
    await callJson(client, { system: "s", input: "i", schema: Schema });
    expect(requests[1]!.messages[1]).toEqual({ role: "assistant", text: "(empty output)" });
  });

  it("gives up after exactly one retry", async () => {
    const { client, requests } = fakeClient("bad", "still bad", '{"ok":true}');
    await expect(callJson(client, { system: "s", input: "i", schema: Schema })).rejects.toBeInstanceOf(LlmJsonError);
    expect(requests).toHaveLength(2);
  });

  it("builds the retry instruction exactly as the PRD words it", () => {
    expect(RETRY_INSTRUCTION("Unexpected token")).toBe(
      "Your last output was invalid JSON: Unexpected token. Return only valid JSON.",
    );
  });
});

describe("GeminiLlmClient", () => {
  const okBody = {
    candidates: [
      {
        content: { parts: [{ text: "thinking...", thought: true }, { text: '{"ok":' }, { text: "true}" }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 7 },
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("sends the key in a header, maps roles and config, and joins non-thought parts", async () => {
    const fetchImpl = vi.fn(async () => json(200, okBody));
    const client = new GeminiLlmClient("gemini-3.8-flash", { apiKey: "SECRET-KEY", thinkingLevel: "LOW", fetchImpl });
    const res = await client.complete({
      system: "sys",
      messages: [
        { role: "user", text: "a" },
        { role: "assistant", text: "b" },
      ],
      temperature: 0.2,
      maxTokens: 100,
      json: true,
    });
    expect(res).toMatchObject({ text: '{"ok":true}', stopReason: "STOP", usage: { inputTokens: 10, thinkingTokens: 7 } });

    const [url, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent");
    expect(url).not.toContain("SECRET-KEY");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("SECRET-KEY");
    expect(JSON.parse(init.body as string)).toEqual({
      systemInstruction: { parts: [{ text: "sys" }] },
      contents: [
        { role: "user", parts: [{ text: "a" }] },
        { role: "model", parts: [{ text: "b" }] },
      ],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 100,
        responseMimeType: "application/json",
        thinkingConfig: { thinkingLevel: "LOW" },
      },
    });
  });

  it("retries a 429 using the server's retry delay, then succeeds", async () => {
    const sleep = vi.fn(async () => {});
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ retryDelay: "2s" }] } }))
      .mockResolvedValueOnce(json(200, okBody));
    const client = new GeminiLlmClient("gemini-3.8-flash", { apiKey: "k", fetchImpl, sleep });
    const res = await client.complete({ system: "s", messages: [{ role: "user", text: "x" }], temperature: 0, maxTokens: 9 });
    expect(res.text).toBe('{"ok":true}');
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("does not wait for a long retry delay; throws an LlmError without the key", async () => {
    const fetchImpl = vi.fn(async () =>
      json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota", details: [{ retryDelay: "40s" }] } }),
    );
    const client = new GeminiLlmClient("gemini-3.8-flash", { apiKey: "SECRET-KEY", fetchImpl, sleep: async () => {} });
    const err = await client
      .complete({ system: "s", messages: [{ role: "user", text: "x" }], temperature: 0, maxTokens: 9 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).details).toMatchObject({ provider: "gemini", status: 429, retryable: true });
    expect(String((err as Error).message)).not.toContain("SECRET-KEY");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("throws on a blocked prompt or an empty answer", async () => {
    const blocked = new GeminiLlmClient("m", {
      apiKey: "k",
      fetchImpl: async () => json(200, { promptFeedback: { blockReason: "SAFETY" } }),
    });
    await expect(
      blocked.complete({ system: "s", messages: [{ role: "user", text: "x" }], temperature: 0, maxTokens: 9 }),
    ).rejects.toThrow(/SAFETY/);
    const empty = new GeminiLlmClient("m", {
      apiKey: "k",
      fetchImpl: async () => json(200, { candidates: [{ content: { parts: [] }, finishReason: "MAX_TOKENS" }] }),
    });
    await expect(
      empty.complete({ system: "s", messages: [{ role: "user", text: "x" }], temperature: 0, maxTokens: 9 }),
    ).rejects.toThrow(/MAX_TOKENS/);
  });

  it("refuses a missing key or a model id that could change the URL", () => {
    expect(() => new GeminiLlmClient("gemini-3.8-flash", { apiKey: "" })).toThrow(/key/);
    expect(() => new GeminiLlmClient("../evil?x=1", { apiKey: "k" })).toThrow(/model id/);
  });
});

describe("router config", () => {
  it("defaults to Bedrock and requires a model id", () => {
    expect(routerLlmConfigFromEnv({ ROUTER_MODEL_ID: "in.anthropic.claude-sonnet-5", AWS_REGION: "ap-south-1" })).toEqual({
      provider: "bedrock",
      modelId: "in.anthropic.claude-sonnet-5",
      region: "ap-south-1",
    });
    expect(() => routerLlmConfigFromEnv({})).toThrow(/ROUTER_MODEL_ID/);
  });

  it("reads the Gemini settings and rejects unknown providers", () => {
    expect(
      routerLlmConfigFromEnv({ ROUTER_PROVIDER: "Gemini", ROUTER_MODEL_ID: "gemini-3.8-flash", ROUTER_THINKING_LEVEL: "LOW" }),
    ).toEqual({ provider: "gemini", modelId: "gemini-3.8-flash", thinkingLevel: "LOW" });
    expect(() => routerLlmConfigFromEnv({ ROUTER_PROVIDER: "openai", ROUTER_MODEL_ID: "x" })).toThrow();
  });

  it("creates the right client", () => {
    expect(createLlmClient({ provider: "bedrock", modelId: "m", region: "ap-south-1" }).provider).toBe("bedrock");
    expect(createLlmClient({ provider: "gemini", modelId: "m", apiKey: "k" }).provider).toBe("gemini");
    expect(() => createLlmClient({ provider: "gemini", modelId: "m" })).toThrow(/API key/);
  });
});
