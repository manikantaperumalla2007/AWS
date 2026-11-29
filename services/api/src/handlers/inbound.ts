// inbound Lambda: one Instinct message per invocation from the inbound FIFO
// queue (batch size 1, one message group, so messages arrive in order).
// Bad bodies are logged and dropped; any other error propagates so SQS
// redelivers the message and finally moves it to the DLQ.

import type { SQSEvent } from "aws-lambda";
import { InboundMessageSchema } from "@govagent/shared";
import { handleInstinctMessage } from "../engine/index.js";
import { createEngineDeps, jsonLogger } from "../lib/aws.js";
import type { EngineDeps } from "../lib/ports.js";

let deps: EngineDeps | undefined; // created once per container, on first use

export const handler = async (event: SQSEvent): Promise<void> => {
  for (const record of event.Records) {
    // Bodies hold Instinct's text (may quote user details): log ids and issue paths only.
    let body: unknown;
    try {
      body = JSON.parse(record.body);
    } catch {
      jsonLogger.warn("inbound: body is not JSON, dropped", { sqsMessageId: record.messageId });
      continue;
    }
    const parsed = InboundMessageSchema.safeParse(body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.map(String).join(".")}: ${i.code}`);
      jsonLogger.warn("inbound: invalid message, dropped", { sqsMessageId: record.messageId, issues });
      continue;
    }
    await handleInstinctMessage((deps ??= createEngineDeps()), parsed.data);
  }
};
