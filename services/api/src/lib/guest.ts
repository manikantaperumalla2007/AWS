// Public guest mode (docs/GUEST-MODE.md): the daily quotas shared by the api
// Lambda (users, conversations, messages) and the engine (jobs). The caller's
// IP only ever goes into a quota key: never into logs, responses or job events.

import { isIP } from "node:net";
import { GUEST_LIMITS, type GuestQuota } from "@govagent/shared";
import type { Store } from "./ports.js";

/** Stands in for a missing or malformed IP: all such callers share one per-IP quota. */
export const UNKNOWN_IP = "unknown";

/** The IP API Gateway saw (requestContext.http.sourceIp), or UNKNOWN_IP if it isn't a plain IP address. */
export function guestIp(raw: string | undefined | null): string {
  const ip = raw?.trim() ?? "";
  return ip.length <= 64 && isIP(ip) !== 0 ? ip : UNKNOWN_IP;
}

/**
 * The per-IP counter's id for an IP. An IPv6 user typically owns a whole /64 and
 * can pick any address in it, so IPv6 addresses are counted per /64.
 */
export function ipBucket(raw: string | undefined | null): string {
  const ip = guestIp(raw);
  if (isIP(ip) !== 6) return ip;
  return `${expandIpv6(ip).slice(0, 4).join(":")}::/64`;
}

/** "2001:db8::1" -> ["2001", "db8", "0", "0", "0", "0", "0", "1"] (lowercase, no leading zeros). */
function expandIpv6(ip: string): string[] {
  let text = ip.toLowerCase().split("%")[0] ?? "";
  // An embedded IPv4 tail ("::ffff:1.2.3.4") is two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill("0");
  return [...left, ...zeros, ...right].map((g) => parseInt(g, 16).toString(16));
}

/** "2026-11-30#ip#203.0.113.7#messages" or "2026-11-30#all#jobs": one counter per UTC day. */
export function quotaKey(at: string, scope: { ip: string } | "all", what: GuestQuota): string {
  const day = at.slice(0, 10);
  return scope === "all" ? `${day}#all#${what}` : `${day}#ip#${ipBucket(scope.ip)}#${what}`;
}

/**
 * Takes one unit of `what` for this IP, then one of the all-guests quota. False
 * when either is used up (a caller stopped by its own IP limit takes nothing
 * from everyone else's).
 */
export async function consumeGuestQuota(store: Store, ip: string, what: GuestQuota, at: string): Promise<boolean> {
  const limits = GUEST_LIMITS[what];
  if (!(await store.consumeQuota(quotaKey(at, { ip }, what), limits.perIp, at))) return false;
  return store.consumeQuota(quotaKey(at, "all", what), limits.all, at);
}
