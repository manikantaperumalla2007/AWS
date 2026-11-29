// Google Gemini API (generateContent), used as a temporary stand-in while
// Bedrock is blocked on the account. Plain fetch, no SDK.
//
// The API key goes in the x-goog-api-key header, never in the URL, and is
// never included in errors or logs.

import { LlmError, type LlmClient, type LlmRequest, type LlmResponse } from "./client.js";

const API_BASE = "https://generativelanguage.googleapis.com/v1beta";

export interface GeminiOptions {
  apiKey: string;
  /** generationConfig.thinkingConfig.thinkingLevel, e.g. "LOW". Omitted when unset. */
  thinkingLevel?: string;
  /** Per request (headers and body). A timeout is not retried. */
  timeoutMs?: number;
  /** Retries on 429 / 5xx. Waits longer than maxRetryWaitMs are not attempted. */
  maxRetries?: number;
  maxRetryWaitMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
}

interface GeminiResponseBody {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
  error?: { code?: number; message?: string; status?: string; details?: Array<Record<string, unknown>> };
}

export class GeminiLlmClient implements LlmClient {
  readonly provider = "gemini" as const;
  private readonly opts: Required<Omit<GeminiOptions, "thinkingLevel">> & { thinkingLevel?: string };

  constructor(
    readonly modelId: string,
    opts: GeminiOptions,
  ) {
    if (!opts.apiKey) throw new Error("Gemini API key is missing");
    if (!/^[a-z0-9][a-z0-9.\-]*$/i.test(modelId)) throw new Error(`Invalid Gemini model id: ${modelId}`);
    this.opts = {
      // Defaults for a model used without a fallback; createLlmClient (llm/index.ts)
      // holds the time budget and tightens these when a fallback model is set.
      timeoutMs: 25_000,
      maxRetries: 1,
      maxRetryWaitMs: 10_000,
      fetchImpl: fetch,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      ...opts,
    };
  }

  buildBody(req: LlmRequest): Record<string, unknown> {
    return {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: req.messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.text }] })),
      generationConfig: {
        temperature: req.temperature,
        maxOutputTokens: req.maxTokens,
        ...(req.json ? { responseMimeType: "application/json" } : {}),
        ...(this.opts.thinkingLevel ? { thinkingConfig: { thinkingLevel: this.opts.thinkingLevel } } : {}),
      },
    };
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const url = `${API_BASE}/models/${this.modelId}:generateContent`;
    const body = JSON.stringify(this.buildBody(req));
    const started = Date.now();

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.opts.fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": this.opts.apiKey },
          body,
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
      } catch (err) {
        throw new LlmError(`Gemini request failed: ${(err as Error).message}`, { provider: "gemini", retryable: true });
      }

      let data: GeminiResponseBody;
      try {
        data = (await res.json()) as GeminiResponseBody;
      } catch (err) {
        // An error page need not be JSON. A 200 whose body can't be read (timeout or dropped
        // connection mid-body) is a failed request, worth another model.
        if (res.ok) {
          throw new LlmError(`Gemini response could not be read: ${(err as Error).message}`, {
            provider: "gemini",
            retryable: true,
          });
        }
        data = {};
      }

      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500;
        const wait = retryWaitMs(data, attempt);
        if (retryable && attempt < this.opts.maxRetries && wait <= this.opts.maxRetryWaitMs) {
          await this.opts.sleep(wait);
          continue;
        }
        const msg = data.error?.message ?? res.statusText;
        throw new LlmError(`Gemini HTTP ${res.status} ${data.error?.status ?? ""}: ${msg}`.slice(0, 1000), {
          provider: "gemini",
          status: res.status,
          retryable,
        });
      }

      if (data.promptFeedback?.blockReason) {
        throw new LlmError(`Gemini blocked the prompt: ${data.promptFeedback.blockReason}`, { provider: "gemini" });
      }
      const candidate = data.candidates?.[0];
      const text = (candidate?.content?.parts ?? [])
        .filter((p) => !p.thought && typeof p.text === "string")
        .map((p) => p.text)
        .join("");
      if (!candidate || (text === "" && candidate.finishReason && candidate.finishReason !== "STOP")) {
        throw new LlmError(`Gemini returned no text (finishReason: ${candidate?.finishReason ?? "none"})`, {
          provider: "gemini",
        });
      }
      const u = data.usageMetadata;
      return {
        text,
        ...(candidate.finishReason ? { stopReason: candidate.finishReason } : {}),
        usage: {
          ...(u?.promptTokenCount !== undefined ? { inputTokens: u.promptTokenCount } : {}),
          ...(u?.candidatesTokenCount !== undefined ? { outputTokens: u.candidatesTokenCount } : {}),
          ...(u?.thoughtsTokenCount !== undefined ? { thinkingTokens: u.thoughtsTokenCount } : {}),
        },
        latencyMs: Date.now() - started,
      };
    }
  }
}

/** Server-suggested delay (RetryInfo "12s") or exponential backoff: 1 s, 3 s, 9 s... */
function retryWaitMs(data: GeminiResponseBody, attempt: number): number {
  for (const d of data.error?.details ?? []) {
    const delay = d["retryDelay"];
    if (typeof delay === "string") {
      const m = /^(\d+(?:\.\d+)?)s$/.exec(delay);
      if (m) return Math.ceil(Number(m[1]) * 1000);
    }
  }
  return 1000 * 3 ** attempt;
}
