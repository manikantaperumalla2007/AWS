// Test harness for the HTTP app: MemoryStore, fake AWS adapters and API
// Gateway v2 events built the way HTTP API delivers them.

import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { PlanningOutputSchema, type JobRecord, type ProcessEvent } from "@govagent/shared";
import { createApiApp, type ApiDeps } from "../../src/http/app.js";
import type { Clock, Logger, Presigner, ProcessInvoker } from "../../src/lib/ports.js";
import { MemoryStore } from "../../src/lib/store-memory.js";

export const API_KEY = "test-key-5b7e0c1d9a";
export const START = new Date("2026-11-29T10:00:00.000Z");

export const ROUTE_KEYS = [
  "POST /users",
  "PUT /users/{userId}/profile",
  "POST /conversations",
  "POST /conversations/{id}/messages",
  "GET /conversations/{id}/messages",
  "GET /jobs/{jobId}",
  "GET /jobs/{jobId}/events",
] as const;

export class FakeInvoker implements ProcessInvoker {
  readonly calls: ProcessEvent[] = [];
  fail = false;
  async invoke(event: ProcessEvent): Promise<void> {
    if (this.fail) throw new Error("Rate exceeded");
    this.calls.push(event);
  }
}

export class FakePresigner implements Presigner {
  async url(s3Key: string): Promise<string> {
    return `https://bucket.example/${s3Key}?X-Amz-Signature=sig`;
  }
}

export class FakeClock implements Clock {
  private ms = START.getTime();
  now(): Date {
    return new Date(this.ms);
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

export class MemoryLog implements Logger {
  readonly lines: Array<{ level: string; message: string; data?: Record<string, unknown> }> = [];
  info(message: string, data?: Record<string, unknown>) {
    this.lines.push({ level: "info", message, ...(data ? { data } : {}) });
  }
  warn(message: string, data?: Record<string, unknown>) {
    this.lines.push({ level: "warn", message, ...(data ? { data } : {}) });
  }
  error(message: string, data?: Record<string, unknown>) {
    this.lines.push({ level: "error", message, ...(data ? { data } : {}) });
  }
  /** Everything logged, as one string, for "never logged" assertions. */
  text(): string {
    return JSON.stringify(this.lines);
  }
}

export interface RequestOptions {
  params?: Record<string, string>;
  query?: Record<string, string>;
  /** Serialized with JSON.stringify. */
  body?: unknown;
  /** Sent as is (e.g. malformed JSON). */
  rawBody?: string;
  base64?: boolean;
  /** Header value; null leaves the header out. Default: the right key. */
  apiKey?: string | null;
  /** requestContext.http.sourceIp; null leaves it out. Default: 203.0.113.1. */
  sourceIp?: string | null;
}

export function makeEvent(routeKey: string, opts: RequestOptions = {}): APIGatewayProxyEventV2 {
  const [method = "GET", template = "/"] = routeKey.split(" ");
  const rawPath = template.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(opts.params?.[name] ?? ""));
  const headers: Record<string, string> = { "content-type": "application/json", host: "api.example" };
  if (opts.apiKey !== null) headers["x-api-key"] = opts.apiKey ?? API_KEY;
  let body = opts.rawBody ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  if (body !== undefined && opts.base64) body = Buffer.from(body, "utf8").toString("base64");
  return {
    version: "2.0",
    routeKey,
    rawPath,
    rawQueryString: new URLSearchParams(opts.query ?? {}).toString(),
    headers,
    ...(opts.query ? { queryStringParameters: opts.query } : {}),
    ...(opts.params ? { pathParameters: opts.params } : {}),
    requestContext: {
      accountId: "123456789012",
      apiId: "api",
      domainName: "api.example",
      domainPrefix: "api",
      http: {
        method,
        path: rawPath,
        protocol: "HTTP/1.1",
        ...(opts.sourceIp === null ? {} : { sourceIp: opts.sourceIp ?? "203.0.113.1" }),
        userAgent: "vitest",
      } as APIGatewayProxyEventV2["requestContext"]["http"],
      requestId: "req-1",
      routeKey,
      stage: "$default",
      time: "29/Nov/2026:10:00:00 +0000",
      timeEpoch: START.getTime(),
    },
    ...(body !== undefined ? { body } : {}),
    isBase64Encoded: opts.base64 ?? false,
  };
}

export interface ApiResponse {
  status: number;
  headers: Record<string, unknown>;
  // Parsed JSON body; tests read fields freely.
  body: any;
  raw: string;
}

export function setup(overrides: Partial<ApiDeps> = {}) {
  const store = new MemoryStore();
  const invoker = new FakeInvoker();
  const presigner = new FakePresigner();
  const clock = new FakeClock();
  const log = new MemoryLog();
  const app = createApiApp({
    store,
    invoker,
    presigner,
    getApiKey: async () => API_KEY,
    clock,
    log,
    ...overrides,
  });
  const call = async (routeKey: string, opts: RequestOptions = {}): Promise<ApiResponse> => {
    const res = await app(makeEvent(routeKey, opts));
    const raw = res.body ?? "";
    return { status: res.statusCode ?? 0, headers: res.headers ?? {}, body: raw ? JSON.parse(raw) : undefined, raw };
  };
  return { store, invoker, presigner, clock, log, app, call };
}

export type Harness = ReturnType<typeof setup>;

/** Creates a user and a conversation through the API. */
export async function userAndConversation(h: Harness, profile: Record<string, string> = { full_name: "Asha Rao" }) {
  const user = await h.call("POST /users", { body: { profile } });
  const conv = await h.call("POST /conversations", { body: { userId: user.body.userId } });
  return { userId: user.body.userId as string, conversationId: conv.body.conversationId as string };
}

export function sampleJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const plan = PlanningOutputSchema.parse({
    status: "ready",
    message_to_user: "",
    language: "en",
    task_type: "COMPLAINT",
    goal: "Register a complaint about a wrong electricity bill",
    authority: "Provider Y",
    region: { state: "State X", district: "A", city: "B" },
    site_id: "elec_complaint_stateX_providerY",
    start_url: "https://example.gov.in/complaint",
    flow: ["LOGIN_OTP", "FILL", "SUBMIT"],
    steps: ["Open 'Consumer Services'"],
    fields_needed: ["full_name", "consumer_number"],
    missing_fields: [],
    free_text: { complaint: "My bill for October is twice the usual amount." },
    expected_output: "complaint number and status",
  });
  return {
    jobId: "J7K2Q9",
    conversationId: "c0ffee00-0000-4000-8000-000000000001",
    userId: "a11ce000-0000-4000-8000-000000000001",
    status: "WAITING_USER",
    plan,
    pending: { type: "OTP", promptToUser: "The website just sent an OTP to your number ending 4821.", askedAt: "2026-11-29T09:58:00.000Z" },
    counters: { routerExchanges: 2, helpCount: 1, retryCount: 0 },
    screenshots: ["jobs/J7K2Q9/01A.png", "jobs/J7K2Q9/01B.jpg"],
    result: null,
    failure: null,
    stagesSent: ["started", "logging_in"],
    chatStartSk: null,
    sentAt: "2026-11-29T09:50:00.000Z",
    lastInstinctAt: "2026-11-29T09:58:00.000Z",
    lastUserAt: null,
    lastStageAt: "2026-11-29T09:58:00.000Z",
    verifyingSince: null,
    createdAt: "2026-11-29T09:49:00.000Z",
    updatedAt: "2026-11-29T09:58:00.000Z",
    ...overrides,
  };
}
