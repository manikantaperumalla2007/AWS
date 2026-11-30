// Response shapes of the GovAgent HTTP API. Mirrors
// services/api/src/lib/api-types.ts (kept as a copy so the web app has no
// build-time link to the backend workspace).

export type JobStatus = "QUEUED" | "SENT" | "RUNNING" | "WAITING_USER" | "VERIFYING" | "DONE" | "FAILED" | "ABORTED";
export type PendingType = "OTP" | "CAPTCHA" | "CONSENT" | "ROUTER_QUESTION";
export type Stage = "started" | "logging_in" | "filling" | "submitting" | "slow";

export const TERMINAL: readonly JobStatus[] = ["DONE", "FAILED", "ABORTED"];
export const isTerminal = (s: JobStatus | undefined): boolean => !!s && TERMINAL.includes(s);

export type Profile = Record<string, string>;

export interface Attachment {
  key: string;
  url: string;
}

export interface ApiMessage {
  sk: string;
  role: "user" | "assistant";
  text: string;
  attachments: Attachment[];
  jobId: string | null;
  createdAt: string;
}

export interface ListMessagesResponse {
  messages: ApiMessage[];
  cursor: string | null;
}

export interface JobPlan {
  task_type: string;
  goal: string;
  authority: string;
  region: { state: string; district: string; city: string };
  site_id: string | null;
  start_url: string | null;
  flow: string[];
  fields_needed: string[];
  expected_output: string;
}

export interface JobResponse {
  jobId: string;
  conversationId: string;
  status: JobStatus;
  plan: JobPlan;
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

export interface JobEventsResponse {
  jobId: string;
  events: ApiJobEvent[];
  cursor: string | null;
}

/** What the screens need from a backend: the real API or the offline demo. */
export interface Api {
  readonly mode: "live" | "demo";
  ping(): Promise<void>;
  createUser(profile: Profile): Promise<{ userId: string }>;
  updateProfile(userId: string, profile: Record<string, string | null>): Promise<{ userId: string; profileFields: string[] }>;
  createConversation(userId: string): Promise<{ conversationId: string }>;
  postMessage(conversationId: string, text: string): Promise<{ accepted: true; sk: string }>;
  listMessages(conversationId: string, after?: string | null): Promise<ListMessagesResponse>;
  /** conversationId: required by the server for a guest (job ids are short and guessable). */
  getJob(jobId: string, conversationId?: string): Promise<JobResponse>;
  listJobEvents(jobId: string, after?: string | null, conversationId?: string): Promise<JobEventsResponse>;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: { error?: string; details?: { path?: string; message?: string }[] } | null,
  ) {
    super(body?.details?.[0]?.message ?? body?.error ?? `Request failed (${status})`);
  }
}
