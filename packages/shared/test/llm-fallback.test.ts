// The fallback model and the time limits createLlmClient gives each model.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FallbackLlmClient,
  LlmError,
  createLlmClient,
  routerLlmConfigFromEnv,
  type LlmClient,
  type LlmRequest,
} from "../src/llm/index.js";

const req: LlmRequest = { system: "s", messages: [{ role: "user", text: "x" }], temperature: 0.2, maxTokens: 10 };

function answering(modelId: string, text: string): LlmClient {
  return { provider: "gemini", modelId, complete: async () => ({ text }) };
}

function failing(modelId: string, error: Error): LlmClient {
  return {
    provider: "gemini",
    modelId,
    complete: async () => {
      throw error;
    },
  };
}

describe("FallbackLlmClient", () => {
  it("uses the fallback model only for overload/unreachable errors", async () => {
    const ok = answering("b", "from-b");
    const overloaded = failing(
      "a",
      new LlmError("Gemini HTTP 503 UNAVAILABLE", { provider: "gemini", status: 503, retryable: true }),
    );
    const badRequest = failing("a", new LlmError("Gemini HTTP 400", { provider: "gemini", status: 400, retryable: false }));
    let fellBack = 0;
    expect((await new FallbackLlmClient(overloaded, ok, () => fellBack++).complete(req)).text).toBe("from-b");
    expect(fellBack).toBe(1);
    await expect(new FallbackLlmClient(badRequest, ok).complete(req)).rejects.toThrow(/400/);
  });

  it("uses the fallback after a timeout or network failure, which has no HTTP status", async () => {
    const timedOut = failing("a", new LlmError("Gemini request failed: timeout", { provider: "gemini", retryable: true }));
    expect((await new FallbackLlmClient(timedOut, answering("b", "from-b")).complete(req)).text).toBe("from-b");
  });

  it("does not use the fallback for an error that is not a provider failure", async () => {
    const bug = failing("a", new TypeError("boom"));
    await expect(new FallbackLlmClient(bug, answering("b", "from-b")).complete(req)).rejects.toThrow("boom");
  });

  it("reports the fallback's error when both models fail, and names both models", async () => {
    const a = failing("a", new LlmError("a is overloaded", { provider: "gemini", status: 503, retryable: true }));
    const b = failing("b", new LlmError("b timed out", { provider: "gemini", retryable: true }));
    const client = new FallbackLlmClient(a, b);
    expect(client.modelId).toBe("a|b");
    expect(client.provider).toBe("gemini");
    await expect(client.complete(req)).rejects.toThrow("b timed out");
  });
});

describe("fallback settings from env", () => {
  it("reads ROUTER_FALLBACK_MODEL_ID and builds a fallback client", () => {
    const cfg = routerLlmConfigFromEnv({
      ROUTER_PROVIDER: "gemini",
      ROUTER_MODEL_ID: "gemini-3.5-flash-lite",
      ROUTER_THINKING_LEVEL: "MINIMAL",
      ROUTER_FALLBACK_MODEL_ID: "gemini-3.8-flash",
    });
    expect(cfg.fallbackModelId).toBe("gemini-3.8-flash");
    expect(createLlmClient({ ...cfg, apiKey: "k" }).modelId).toBe("gemini-3.5-flash-lite|gemini-3.8-flash");
    expect(routerLlmConfigFromEnv({ ROUTER_MODEL_ID: "m", ROUTER_FALLBACK_MODEL_ID: "m" }).fallbackModelId).toBeUndefined();
  });

  it("reads ROUTER_FALLBACK_THINKING_LEVEL next to the fallback model", () => {
    expect(
      routerLlmConfigFromEnv({
        ROUTER_PROVIDER: "gemini",
        ROUTER_MODEL_ID: "gemini-3.5-flash-lite",
        ROUTER_THINKING_LEVEL: "MINIMAL",
        ROUTER_FALLBACK_MODEL_ID: " gemini-3.8-flash ",
        ROUTER_FALLBACK_THINKING_LEVEL: " LOW ",
      }),
    ).toEqual({
      provider: "gemini",
      modelId: "gemini-3.5-flash-lite",
      thinkingLevel: "MINIMAL",
      fallbackModelId: "gemini-3.8-flash",
      fallbackThinkingLevel: "LOW",
    });
  });

  it("drops the fallback thinking level when there is no fallback model", () => {
    const alone = { ROUTER_PROVIDER: "gemini", ROUTER_MODEL_ID: "m", ROUTER_FALLBACK_THINKING_LEVEL: "LOW" };
    expect(routerLlmConfigFromEnv(alone)).toEqual({ provider: "gemini", modelId: "m" });
    expect(routerLlmConfigFromEnv({ ...alone, ROUTER_FALLBACK_MODEL_ID: "m" })).toEqual({ provider: "gemini", modelId: "m" });
  });
});

describe("time limits per Gemini model (createLlmClient)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const overloaded = () =>
    new Response(JSON.stringify({ error: { code: 503, status: "UNAVAILABLE", details: [{ retryDelay: "0s" }] } }), {
      status: 503,
    });
  const answer = (text: string) =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] }), { status: 200 });

  /** Replaces global fetch; returns the models called, their thinking levels and the timeouts asked for. */
  function stubGemini(respond: (call: number) => Response | Promise<Response>) {
    const calls: Array<{ model: string; thinkingLevel: string | undefined }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { generationConfig: { thinkingConfig?: { thinkingLevel: string } } };
      calls.push({
        model: /models\/([^:]+):/.exec(url)![1]!,
        thinkingLevel: body.generationConfig.thinkingConfig?.thinkingLevel,
      });
      return respond(calls.length);
    });
    const timeout = vi.spyOn(AbortSignal, "timeout");
    return { calls, timeouts: () => timeout.mock.calls.map(([ms]) => ms) };
  }

  const withFallback = {
    provider: "gemini" as const,
    modelId: "primary-model",
    thinkingLevel: "MINIMAL",
    fallbackModelId: "fallback-model",
    apiKey: "k",
  };

  it("with a fallback: 15 s for the primary without a retry, then 15 s for the fallback without a retry", async () => {
    const gemini = stubGemini(overloaded);
    const fellBack: unknown[] = [];
    const client = createLlmClient({ ...withFallback, fallbackThinkingLevel: "LOW" }, (err) => fellBack.push(err));

    const err = await client.complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).details).toMatchObject({ status: 503, retryable: true });
    // One request per model: the fallback is the retry.
    expect(gemini.calls).toEqual([
      { model: "primary-model", thinkingLevel: "MINIMAL" },
      { model: "fallback-model", thinkingLevel: "LOW" },
    ]);
    expect(gemini.timeouts()).toEqual([15_000, 15_000]);
    expect(fellBack).toHaveLength(1);
    expect(fellBack[0]).toBeInstanceOf(LlmError);
  });

  it("the primary's thinking level is not passed to the fallback model", async () => {
    const gemini = stubGemini((call) => (call === 1 ? overloaded() : answer("from-fallback")));
    const res = await createLlmClient(withFallback).complete(req);
    expect(res.text).toBe("from-fallback");
    expect(gemini.calls).toEqual([
      { model: "primary-model", thinkingLevel: "MINIMAL" },
      { model: "fallback-model", thinkingLevel: undefined },
    ]);
  });

  it("with a fallback: a primary that times out is not retried, the fallback answers", async () => {
    const gemini = stubGemini((call) => {
      if (call === 1) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      return answer("from-fallback");
    });
    expect((await createLlmClient(withFallback).complete(req)).text).toBe("from-fallback");
    expect(gemini.calls.map((c) => c.model)).toEqual(["primary-model", "fallback-model"]);
  });

  it("without a fallback: 25 s per request and one retry of an overloaded answer", async () => {
    const gemini = stubGemini((call) => (call === 1 ? overloaded() : answer("second try")));
    const client = createLlmClient({ provider: "gemini", modelId: "only-model", thinkingLevel: "MINIMAL", apiKey: "k" });
    expect((await client.complete(req)).text).toBe("second try");
    expect(gemini.calls).toEqual([
      { model: "only-model", thinkingLevel: "MINIMAL" },
      { model: "only-model", thinkingLevel: "MINIMAL" },
    ]);
    expect(gemini.timeouts()).toEqual([25_000, 25_000]);
  });

  it("without a fallback: gives up after the one retry", async () => {
    const gemini = stubGemini(overloaded);
    const client = createLlmClient({ provider: "gemini", modelId: "only-model", apiKey: "k" });
    await expect(client.complete(req)).rejects.toBeInstanceOf(LlmError);
    expect(gemini.calls).toHaveLength(2);
  });
});
