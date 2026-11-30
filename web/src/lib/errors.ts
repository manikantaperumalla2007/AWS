// What to tell the person when a call to the backend fails. The two answers
// that matter for the public version get their own words: too many messages
// (429, docs/GUEST-MODE.md "Limits") and a refused key (401).

import type { Access } from "./connection";
import { ApiError } from "./types";

export type ProblemKey = "rate_limited" | "key_rejected" | "guest_unavailable";

/** A friendly message for a failed call, or null when the caller's usual message fits. */
export function problemKey(err: unknown, access: Access): ProblemKey | null {
  if (!(err instanceof ApiError)) return null;
  // The api Lambda answers {"error":"rate limited"}; API Gateway's own throttling is also a 429.
  if (err.status === 429) return "rate_limited";
  if (err.status === 401) {
    // A guest sends no key, so a 401 means the server has no public version (yet).
    if (access === "guest") return "guest_unavailable";
    if (access === "owner") return "key_rejected";
  }
  return null;
}

/** How a message that could not be posted is handled. */
export type PostFailure = "saved_not_started" | "rate_limited" | "unauthorized" | "failed";

export function postFailure(err: unknown): PostFailure {
  if (!(err instanceof ApiError)) return "failed";
  // Saved but not processed: it comes back through polling; don't resend.
  if (err.status === 502) return "saved_not_started";
  // Nothing was saved: the person can send it again later.
  if (err.status === 429) return "rate_limited";
  if (err.status === 401) return "unauthorized";
  return "failed";
}

/**
 * The words for a failed form (sign-up, "My details", a details slip): the
 * friendly ones above, else the server's own validation message, else generic.
 */
export function errorMessage(err: unknown, access: Access, t: (key: ProblemKey | "error_generic") => string): string {
  const key = problemKey(err, access);
  if (key) return t(key);
  return err instanceof ApiError ? err.message : t("error_generic");
}
