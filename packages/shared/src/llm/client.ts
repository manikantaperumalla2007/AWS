// Provider-neutral LLM interface. The router only depends on this, so the
// model behind it (Bedrock or the temporary Gemini stand-in) is config only.

export type LlmProvider = "bedrock" | "gemini";

export interface LlmMessage {
  role: "user" | "assistant";
  text: string;
}

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  temperature: number;
  maxTokens: number;
  /** Ask the provider for JSON-only output where it supports that. */
  json?: boolean;
}

export interface LlmUsage {
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
}

export interface LlmResponse {
  text: string;
  /** Provider's stop reason, e.g. "end_turn", "max_tokens", "STOP", "MAX_TOKENS". */
  stopReason?: string;
  usage?: LlmUsage;
  latencyMs?: number;
}

export interface LlmClient {
  readonly provider: LlmProvider;
  readonly modelId: string;
  complete(req: LlmRequest): Promise<LlmResponse>;
}

/** A provider call failed (network, auth, quota, blocked content). Never contains the API key. */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly details: { provider: LlmProvider; status?: number; retryable?: boolean } ,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export function isTruncated(stopReason: string | undefined): boolean {
  return stopReason !== undefined && /max[_\s-]?tokens/i.test(stopReason);
}
