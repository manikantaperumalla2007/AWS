// Request parsing and JSON responses for the HTTP API. Nothing here echoes
// request values back: parse errors and validation details name the field
// and the rule, never what the caller sent (it may hold profile values).

import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { ListMessagesQuerySchema } from "@govagent/shared";
import type { z } from "zod";

export type ApiResult = APIGatewayProxyStructuredResultV2;

/** userId and conversationId are randomUUID values. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Job ids (e.g. "J7K2Q9", "UNASSIGNED"); "LOCK#instinct" can never match. */
export const JOB_ID_PATTERN = /^[A-Z0-9]{4,12}$/;

export interface ErrorBody {
  error: string;
  details?: Array<{ path: string; message: string }>;
}

/** Thrown by route code to end the request with this status and body. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: ErrorBody,
  ) {
    super(body.error);
    this.name = "HttpError";
  }
}

export function json(statusCode: number, body: unknown): ApiResult {
  return {
    statusCode,
    // no-store: responses carry presigned URLs and job state that goes stale.
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify(body),
  };
}

export const notFound = (what: string) => new HttpError(404, { error: `${what} not found` });

/** Parses the JSON body (base64-decoded when API Gateway says so). No body counts as {}. */
export function readJsonBody(event: APIGatewayProxyEventV2): unknown {
  if (!event.body) return {};
  const text = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    // JSON.parse's message quotes the input, so it is not passed on.
    throw new HttpError(400, { error: "invalid JSON body" });
  }
}

/** zod-validates input; failures become 400 with { path, message } per issue (zod messages hold no input values). */
export function validate<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new HttpError(400, {
    error: "invalid request",
    details: result.error.issues.map((issue) => ({ path: issue.path.map(String).join("."), message: issue.message })),
  });
}

/** A path parameter that must match `pattern`; anything else is reported as `what` not found. */
export function pathParam(event: APIGatewayProxyEventV2, name: string, pattern: RegExp, what: string): string {
  const value = event.pathParameters?.[name];
  if (!value || !pattern.test(value)) throw notFound(what);
  return value;
}

/** The ?after=<sk> cursor; empty counts as absent. */
export function afterParam(event: APIGatewayProxyEventV2): string | undefined {
  return validate(ListMessagesQuerySchema, event.queryStringParameters ?? {}).after || undefined;
}

/** Error name and (truncated) message for logs. Never request bodies or headers. */
export function errorInfo(err: unknown): { error: string; message: string } {
  const e = err instanceof Error ? err : new Error(String(err));
  return { error: e.name, message: e.message.slice(0, 300) };
}
