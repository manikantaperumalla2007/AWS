// Client for the deployed GovAgent HTTP API (docs/API.md). With the owner's
// key every call sends x-api-key; a guest (no key) sends no such header at all,
// which is how the server tells the public version apart (docs/GUEST-MODE.md).
// Nothing here logs request bodies or the key.

import { ApiError, type Api, type JobEventsResponse, type JobResponse, type ListMessagesResponse, type Profile } from "./types";

/** Request headers. An empty key is left out, never sent as an empty header. */
export function requestHeaders(apiKey: string): Record<string, string> {
  const key = apiKey.trim();
  return key ? { "content-type": "application/json", "x-api-key": key } : { "content-type": "application/json" };
}

export class HttpApi implements Api {
  readonly mode = "live" as const;
  private readonly base: string;

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
  ) {
    this.base = baseUrl.replace(/\/+$/, "");
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: requestHeaders(this.apiKey),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError(0, { error: "network" });
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) throw new ApiError(res.status, (data as ApiError["body"]) ?? null);
    return data as T;
  }

  /**
   * Asks for a job that cannot exist. The server checks the key before anything
   * else, so its own "job not found" answer means the address and the key both
   * work (a wrong key is a 401, never downgraded to guest). A 404 in any other
   * shape comes from some other server at that address.
   */
  async ping(): Promise<void> {
    try {
      await this.request("GET", "/jobs/PING00");
    } catch (err) {
      if (err instanceof ApiError && err.status === 404 && err.body?.error === "job not found") return;
      if (err instanceof ApiError && err.status === 404) throw new ApiError(0, { error: "network" });
      throw err;
    }
  }

  createUser(profile: Profile) {
    return this.request<{ userId: string }>("POST", "/users", { profile });
  }
  updateProfile(userId: string, profile: Record<string, string | null>) {
    return this.request<{ userId: string; profileFields: string[] }>("PUT", `/users/${encodeURIComponent(userId)}/profile`, { profile });
  }
  createConversation(userId: string) {
    return this.request<{ conversationId: string }>("POST", "/conversations", { userId });
  }
  postMessage(conversationId: string, text: string) {
    return this.request<{ accepted: true; sk: string }>("POST", `/conversations/${encodeURIComponent(conversationId)}/messages`, { text });
  }
  listMessages(conversationId: string, after?: string | null) {
    const q = after ? `?after=${encodeURIComponent(after)}` : "";
    return this.request<ListMessagesResponse>("GET", `/conversations/${encodeURIComponent(conversationId)}/messages${q}`);
  }
  // Guests must name the job's conversation (an unguessable id only their browser has).
  getJob(jobId: string, conversationId?: string) {
    const q = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : "";
    return this.request<JobResponse>("GET", `/jobs/${encodeURIComponent(jobId)}${q}`);
  }
  listJobEvents(jobId: string, after?: string | null, conversationId?: string) {
    const params = new URLSearchParams();
    if (after) params.set("after", after);
    if (conversationId) params.set("conversationId", conversationId);
    const q = params.toString() ? `?${params}` : "";
    return this.request<JobEventsResponse>("GET", `/jobs/${encodeURIComponent(jobId)}/events${q}`);
  }
}
