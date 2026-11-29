import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { LlmError, type LlmClient, type LlmRequest, type LlmResponse } from "./client.js";

/** Amazon Bedrock Converse API. The model id is an inference profile, e.g. "in.anthropic.claude-sonnet-5". */
export class BedrockLlmClient implements LlmClient {
  readonly provider = "bedrock" as const;
  private readonly client: BedrockRuntimeClient;
  private readonly timeoutMs: number;

  constructor(
    readonly modelId: string,
    opts: { region?: string; client?: BedrockRuntimeClient; timeoutMs?: number } = {},
  ) {
    this.client = opts.client ?? new BedrockRuntimeClient(opts.region ? { region: opts.region } : {});
    // The SDK sets no request timeout: without this a hung call would run until the Lambda times out.
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const started = Date.now();
    // Covers the whole call, SDK retries included.
    const abortSignal = AbortSignal.timeout(this.timeoutMs);
    try {
      const res = await this.client.send(
        new ConverseCommand({
          modelId: this.modelId,
          system: [{ text: req.system }],
          messages: req.messages.map((m) => ({ role: m.role, content: [{ text: m.text }] })),
          inferenceConfig: { temperature: req.temperature, maxTokens: req.maxTokens },
        }),
        { abortSignal },
      );
      const text = (res.output?.message?.content ?? [])
        .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
        .join("");
      return {
        text,
        ...(res.stopReason ? { stopReason: res.stopReason } : {}),
        usage: {
          ...(res.usage?.inputTokens !== undefined ? { inputTokens: res.usage.inputTokens } : {}),
          ...(res.usage?.outputTokens !== undefined ? { outputTokens: res.usage.outputTokens } : {}),
        },
        latencyMs: res.metrics?.latencyMs ?? Date.now() - started,
      };
    } catch (err) {
      if (abortSignal.aborted) {
        throw new LlmError(`Bedrock gave no answer in ${this.timeoutMs} ms`, { provider: "bedrock", retryable: true });
      }
      const e = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
      const status = e.$metadata?.httpStatusCode;
      throw new LlmError(`Bedrock ${e.name ?? "error"}: ${e.message ?? String(err)}`, {
        provider: "bedrock",
        ...(status !== undefined ? { status } : {}),
        retryable: status === 429 || (status !== undefined && status >= 500),
      });
    }
  }
}
