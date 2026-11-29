// AWS adapters for the ports used by outbound.ts and inbound.ts. Credentials
// come from the EC2 instance role; the role only allows these calls on the
// stack's own queues, bucket prefix and /govagent/* parameters.

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { QUEUE_GROUP_ID, toDedupId, type InboundMessage } from "@govagent/shared";
import type { BridgeConfig } from "./config.js";
import type { InboundQueue, ScreenshotStore } from "./inbound.js";
import type { OutboundQueue } from "./outbound.js";

/** Long-poll settings for govagent-outbound.fifo (one message at a time, no bulk sends). */
export const OUTBOUND_RECEIVE = { MaxNumberOfMessages: 1, WaitTimeSeconds: 20, VisibilityTimeout: 60 } as const;

export function sqsOutboundQueue(sqs: SQSClient, queueUrl: string): OutboundQueue {
  return {
    async receive(signal) {
      const out = await sqs.send(
        new ReceiveMessageCommand({ QueueUrl: queueUrl, ...OUTBOUND_RECEIVE }),
        signal ? { abortSignal: signal } : {},
      );
      const message = out.Messages?.[0];
      if (!message?.ReceiptHandle) return null;
      return { messageId: message.MessageId ?? "", body: message.Body ?? "", receiptHandle: message.ReceiptHandle };
    },
    async remove(receiptHandle) {
      await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }));
    },
  };
}

/** govagent-inbound.fifo: one message group, deduplicated on the WhatsApp message id. */
export function sqsInboundQueue(sqs: SQSClient, queueUrl: string): InboundQueue {
  return {
    async send(message: InboundMessage) {
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: JSON.stringify(message),
          MessageGroupId: QUEUE_GROUP_ID,
          MessageDeduplicationId: toDedupId(message.waMessageId),
        }),
      );
    },
  };
}

export function s3ScreenshotStore(s3: S3Client, bucket: string): ScreenshotStore {
  return {
    async put(key, body, contentType) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
    },
  };
}

/** Reads a String parameter; null when it does not exist. */
export async function readParameter(ssm: SSMClient, name: string): Promise<string | null> {
  try {
    const out = await ssm.send(new GetParameterCommand({ Name: name }));
    return out.Parameter?.Value ?? null;
  } catch (err) {
    if ((err as { name?: unknown }).name === "ParameterNotFound") return null;
    throw err;
  }
}

export function createAwsAdapters(config: BridgeConfig) {
  const sqs = new SQSClient({ region: config.region });
  const s3 = new S3Client({ region: config.region });
  const ssm = new SSMClient({ region: config.region });
  return {
    outbound: sqsOutboundQueue(sqs, config.outboundQueueUrl),
    inbound: sqsInboundQueue(sqs, config.inboundQueueUrl),
    screenshots: s3ScreenshotStore(s3, config.screenshotBucket),
    readParameter: (name: string) => readParameter(ssm, name),
  };
}
