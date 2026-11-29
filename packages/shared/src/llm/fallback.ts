// Tries a primary model and, when the provider is overloaded or unreachable,
// a fallback model. Free-tier Gemini models hit "503 high demand" spikes; one
// model's spike should not stop the agent.

import { LlmError, type LlmClient, type LlmProvider, type LlmRequest, type LlmResponse } from "./client.js";

/** Errors worth trying another model for: rate limit, 5xx, timeouts, network. */
function isFallbackWorthy(err: unknown): boolean {
  if (!(err instanceof LlmError)) return false;
  const { status, retryable } = err.details;
  return retryable === true || status === 429 || (status !== undefined && status >= 500);
}

export class FallbackLlmClient implements LlmClient {
  readonly provider: LlmProvider;
  readonly modelId: string;

  constructor(
    private readonly primary: LlmClient,
    private readonly fallback: LlmClient,
    private readonly onFallback?: (err: unknown) => void,
  ) {
    this.provider = primary.provider;
    this.modelId = `${primary.modelId}|${fallback.modelId}`;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    try {
      return await this.primary.complete(req);
    } catch (err) {
      if (!isFallbackWorthy(err)) throw err;
      this.onFallback?.(err);
      return this.fallback.complete(req);
    }
  }
}
