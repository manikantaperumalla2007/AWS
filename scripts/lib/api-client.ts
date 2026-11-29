// Typed fetch client for the HTTP API (PRD Section 6, shapes in
// services/api/src/lib/api-types.ts). Used by chat.ts and watch-job.ts.
// The API key goes in the x-api-key header only, never in an error message.

import type {
  CreateConversationResponse,
  CreateUserResponse,
  JobEventsResponse,
  JobResponse,
  ListMessagesResponse,
  PostMessageResponse,
  UpdateProfileResponse,
} from "../../services/api/src/lib/api-types.js";
import { getApiKey, requireOutputs } from "./stack.js";

const TIMEOUT_MS = 15_000;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type Fetch = typeof fetch;

export class ApiClient {
  readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        "x-api-key": this.apiKey,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // non-JSON body (e.g. an API Gateway error page): reported below by status
    }
    if (!res.ok) {
      const err = json as { error?: unknown; message?: unknown; details?: unknown } | null;
      const reason = String(err?.error ?? err?.message ?? (text.slice(0, 200) || res.statusText));
      throw new ApiError(res.status, `${method} ${path} -> ${res.status}: ${reason}`, err?.details);
    }
    return json as T;
  }

  createUser(profile: Record<string, string>): Promise<CreateUserResponse> {
    return this.request("POST", "/users", { profile });
  }

  /** Merge into the profile; a null value removes the field. */
  updateProfile(userId: string, profile: Record<string, string | null>): Promise<UpdateProfileResponse> {
    return this.request("PUT", `/users/${enc(userId)}/profile`, { profile });
  }

  createConversation(userId: string): Promise<CreateConversationResponse> {
    return this.request("POST", "/conversations", { userId });
  }

  postMessage(conversationId: string, text: string): Promise<PostMessageResponse> {
    return this.request("POST", `/conversations/${enc(conversationId)}/messages`, { text });
  }

  listMessages(conversationId: string, after?: string | null): Promise<ListMessagesResponse> {
    return this.request("GET", `/conversations/${enc(conversationId)}/messages${query(after)}`);
  }

  getJob(jobId: string): Promise<JobResponse> {
    return this.request("GET", `/jobs/${enc(jobId)}`);
  }

  listJobEvents(jobId: string, after?: string | null): Promise<JobEventsResponse> {
    return this.request("GET", `/jobs/${enc(jobId)}/events${query(after)}`);
  }
}

const enc = encodeURIComponent;

function query(after: string | null | undefined): string {
  return after ? `?after=${enc(after)}` : "";
}

/** Client for the deployed API: URL from the stack (or GOVAGENT_API_URL), key from SSM (or GOVAGENT_API_KEY). */
export async function createApiClient(): Promise<ApiClient> {
  const { ApiUrl } = await requireOutputs("ApiUrl");
  return new ApiClient(ApiUrl, await getApiKey());
}
