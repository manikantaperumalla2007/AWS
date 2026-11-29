import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { LlmError, type LlmClient, type LlmRequest, type LlmResponse } from "./client.js";

/** Amazon Bedrock Converse API. The model id is an inference profile, e.g. "in.anthropic.claude-sonnet-5". */
export class BedrockLlmClient implements LlmClient {
  readonly provider = "bedrock" as const;
  private readonly client: BedrockRuntimeClient;

  constructor(
    readonly modelId: string,
    opts: { region?: string; client?: BedrockRuntimeClient } = {},
  ) {
    this.client = opts.client ?? new BedrockRuntimeClient(opts.region ? { region: opts.region } : {});
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const started = Date.now();
    try {
      const res = await this.client.send(
        new ConverseCommand({
          modelId: this.modelId,
          system: [{ text: req.system }],
          messages: req.messages.map((m) => ({ role: m.role, content: [{ text: m.text }] })),
          inferenceConfig: { temperature: req.temperature, maxTokens: req.maxTokens },
        }),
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
