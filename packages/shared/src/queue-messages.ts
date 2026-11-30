// SQS message bodies between the backend and the WhatsApp bridge.
// Both queues are FIFO with MessageGroupId "instinct" (DECISIONS.md, open
// question 5): outbound uses a unique MessageDeduplicationId per message,
// inbound uses the WhatsApp message id, so duplicate deliveries are dropped.

import { z } from "zod";

export const QUEUE_GROUP_ID = "instinct";

const OUTBOUND_KINDS = ["TASK", "REPLY", "OTP", "CAPTCHA", "CONSENT", "STOP"] as const;
export type OutboundKind = (typeof OUTBOUND_KINDS)[number];

/** Backend -> bridge: one WhatsApp text to send to Instinct. The text may hold profile values: never log it. */
export const OutboundMessageSchema = z.object({
  v: z.literal(1),
  jobId: z.string().min(1).max(64),
  kind: z.enum(OUTBOUND_KINDS),
  text: z.string().min(1).max(8000),
  createdAt: z.string(),
});
export type OutboundMessage = z.output<typeof OutboundMessageSchema>;

/** Bridge -> backend: one WhatsApp message received from Instinct (text, image, or image with caption). */
export const InboundMessageSchema = z
  .object({
    v: z.literal(1),
    waMessageId: z.string().min(1).max(256),
    from: z.string().min(1).max(128),
    receivedAt: z.string(),
    text: z.string().max(20000).default(""),
    image: z
      .object({ s3Key: z.string().regex(/^jobs\/[A-Za-z0-9#_\-]+\/[A-Za-z0-9._\-]+$/), mimeType: z.string() })
      .nullable()
      .default(null),
  })
  .refine((m) => m.text.trim() !== "" || m.image !== null, { message: "message has neither text nor image" });
export type InboundMessage = z.output<typeof InboundMessageSchema>;

/** SQS MessageDeduplicationId: 1-128 chars of [A-Za-z0-9!"#$%&'()*+,-./:;<=>?@[\]^_`{|}~]. */
export function toDedupId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, "_");
  return (cleaned || "_").slice(0, 128);
}

/** S3 key for a screenshot: jobs/<jobId>/<ulid>.<ext> (Section 4). */
export function screenshotKey(jobId: string, id: string, mimeType: string): string {
  const ext = /png/i.test(mimeType) ? "png" : /webp/i.test(mimeType) ? "webp" : "jpg";
  const safeJob = jobId.replace(/[^A-Za-z0-9#_\-]/g, "_");
  return `jobs/${safeJob}/${id}.${ext}`;
}

/** Payload the api Lambda sends (async) to the process Lambda. */
export const ProcessEventSchema = z.object({
  conversationId: z.string().min(1),
  messageSk: z.string().min(1),
  /** Guest messages only: the caller's IP, used only to count the per-IP job quota (never logged). */
  guestIp: z.string().max(64).optional(),
});
export type ProcessEvent = z.output<typeof ProcessEventSchema>;
