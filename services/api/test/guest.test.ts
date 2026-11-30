// Guest quota keys and IP handling (src/lib/guest.ts).

import { GUEST_LIMITS } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import { consumeGuestQuota, guestIp, ipBucket, quotaKey } from "../src/lib/guest.js";
import { MemoryStore } from "../src/lib/store-memory.js";

const AT = "2026-11-30T23:59:59.999Z";

describe("guestIp", () => {
  it("keeps plain IPv4 and IPv6 addresses", () => {
    expect(guestIp("203.0.113.7")).toBe("203.0.113.7");
    expect(guestIp("2001:db8::1")).toBe("2001:db8::1");
  });

  it.each([undefined, null, "", "  ", "not-an-ip", "203.0.113.7, 10.0.0.1", "203.0.113.999", "x".repeat(80)])(
    "anything else (%s) is 'unknown'",
    (raw) => {
      expect(guestIp(raw)).toBe("unknown");
    },
  );
});

describe("ipBucket", () => {
  it("is the IPv4 address itself", () => {
    expect(ipBucket("198.51.100.20")).toBe("198.51.100.20");
  });

  it("counts IPv6 per /64, whatever the spelling", () => {
    expect(ipBucket("2001:db8:1:2::7")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:0DB8:0001:0002:ffff:0:0:1")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBucket("::1")).toBe("0:0:0:0::/64");
    expect(ipBucket("::ffff:203.0.113.7")).toBe("0:0:0:0::/64");
  });
});

describe("quotaKey", () => {
  it("names the UTC day, the scope and what is counted", () => {
    expect(quotaKey(AT, { ip: "203.0.113.7" }, "messages")).toBe("2026-11-30#ip#203.0.113.7#messages");
    expect(quotaKey(AT, "all", "jobs")).toBe("2026-11-30#all#jobs");
    expect(quotaKey(AT, { ip: "bogus" }, "users")).toBe("2026-11-30#ip#unknown#users");
  });
});

describe("consumeGuestQuota", () => {
  it("takes the per-IP unit first, then the all-guests one", async () => {
    const store = new MemoryStore();
    for (let i = 0; i < GUEST_LIMITS.jobs.perIp; i++) expect(await consumeGuestQuota(store, "203.0.113.7", "jobs", AT)).toBe(true);
    expect(await consumeGuestQuota(store, "203.0.113.7", "jobs", AT)).toBe(false);
    const counters = (await store.listEvents("QUOTA")) as unknown as Array<{ sk: string; n: number }>;
    expect(counters.map((c) => [c.sk, c.n])).toEqual([
      ["2026-11-30#all#jobs", GUEST_LIMITS.jobs.perIp],
      ["2026-11-30#ip#203.0.113.7#jobs", GUEST_LIMITS.jobs.perIp],
    ]);
  });
});
