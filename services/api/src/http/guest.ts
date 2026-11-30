// Guest-mode rules shared by the routes (docs/GUEST-MODE.md): which stored
// records a guest may use, and the per-IP / all-guests daily quotas.

import type { GuestQuota } from "@govagent/shared";
import { consumeGuestQuota } from "../lib/guest.js";
import type { Caller, RouteDeps } from "./app.js";
import { HttpError } from "./io.js";

/** Owners may use every record; guests only those created in guest mode. */
export function mayUse<T extends { guest?: boolean }>(caller: Caller, record: T | null): record is T {
  return record !== null && (caller.kind === "owner" || record.guest === true);
}

/** `{ guest: true }` for records a guest creates, nothing for an owner's (their records stay as they were). */
export function guestMark(caller: Caller): { guest?: true } {
  return caller.kind === "guest" ? { guest: true } : {};
}

/**
 * For a guest, takes one unit of `what` before anything is saved or invoked;
 * over the per-IP or all-guests limit -> 429. Owners are never limited.
 */
export async function takeGuestQuota(deps: RouteDeps, caller: Caller, what: GuestQuota): Promise<void> {
  if (caller.kind !== "guest") return;
  if (await consumeGuestQuota(deps.store, caller.ip, what, deps.clock.now().toISOString())) return;
  // Which limit, never whose IP.
  deps.log.warn("guest rate limited", { what });
  throw new HttpError(429, { error: "rate limited" });
}
