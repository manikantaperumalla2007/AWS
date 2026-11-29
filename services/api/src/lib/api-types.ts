// HTTP API response shapes (Section 6). The CLI (scripts/chat.ts,
// scripts/watch-job.ts) and a future UI depend on these.
// All responses are JSON. Errors: { error: string, details?: unknown } with
// 400 (bad input), 401 (missing/wrong x-api-key), 404, 409, 500.

import type { JobStatus, PendingType } from "@govagent/shared";

/** POST /users -> 201 */
export interface CreateUserResponse {
  userId: string;
}

/** PUT /users/{userId}/profile -> 200. Field names only, never values. */
export interface UpdateProfileResponse {
  userId: string;
  profileFields: string[];
}

/** POST /conversations -> 201 */
export interface CreateConversationResponse {
  conversationId: string;
}

/** POST /conversations/{id}/messages -> 202 */
export interface PostMessageResponse {
  accepted: true;
  sk: string;
}

export interface Attachment {
  key: string;
  /** Presigned GET URL, valid 1 hour. */
  url: string;
}

export interface ApiMessage {
  sk: string;
  role: "user" | "assistant";
  text: string;
  attachments: Attachment[];
  jobId: string | null;
  /** ISO time, taken from the sk. */
  createdAt: string;
}

/** GET /conversations/{id}/messages?after=<sk> -> 200 */
export interface ListMessagesResponse {
  messages: ApiMessage[];
  /** sk of the last message returned (pass as ?after= next time), or the given cursor if none. */
  cursor: string | null;
}

/** GET /jobs/{jobId} -> 200 */
export interface JobResponse {
  jobId: string;
  conversationId: string;
  status: JobStatus;
  plan: {
    task_type: string;
    goal: string;
    authority: string;
    region: { state: string; district: string; city: string };
    site_id: string | null;
    start_url: string | null;
    flow: string[];
    fields_needed: string[];
    expected_output: string;
  };
  pending: { type: PendingType; askedAt: string } | null;
  counters: { routerExchanges: number; helpCount: number; retryCount: number };
  stagesSent: string[];
  screenshots: Attachment[];
  result: Record<string, unknown> | null;
  failure: { code: string; reason: string } | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApiJobEvent {
  sk: string;
  at: string;
  from: string;
  kind: string;
  text: string;
  meta: Record<string, unknown>;
}

/** GET /jobs/{jobId}/events?after=<sk> -> 200 */
export interface JobEventsResponse {
  jobId: string;
  events: ApiJobEvent[];
  cursor: string | null;
}
