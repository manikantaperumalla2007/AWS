// Run from the repository root: npx vitest run web/src
import { describe, expect, it } from "vitest";
import { errorMessage, postFailure, problemKey } from "./errors";
import { ApiError } from "./types";

const rateLimited = new ApiError(429, { error: "rate limited" });
const unauthorized = new ApiError(401, { error: "unauthorized" });

describe("problemKey", () => {
  it("turns 429 rate limited into the friendly 'too many messages' message", () => {
    expect(problemKey(rateLimited, "guest")).toBe("rate_limited");
    expect(problemKey(rateLimited, "owner")).toBe("rate_limited");
    // API Gateway's own throttling answers 429 in another shape: same words.
    expect(problemKey(new ApiError(429, null), "guest")).toBe("rate_limited");
  });

  it("tells an owner the key is wrong, and a guest that the public version is unavailable", () => {
    expect(problemKey(unauthorized, "owner")).toBe("key_rejected");
    expect(problemKey(unauthorized, "guest")).toBe("guest_unavailable");
  });

  it("leaves other failures to the caller's usual message", () => {
    expect(problemKey(new ApiError(500, { error: "internal error" }), "guest")).toBeNull();
    expect(problemKey(new ApiError(0, { error: "network" }), "owner")).toBeNull();
    expect(problemKey(new Error("boom"), "guest")).toBeNull();
  });
});

describe("errorMessage", () => {
  const t = (k: string) => `<${k}>`;
  it("uses the friendly words, then the server's message, then the generic one", () => {
    expect(errorMessage(rateLimited, "guest", t)).toBe("<rate_limited>");
    expect(errorMessage(new ApiError(400, { error: "invalid request", details: [{ message: "name too long" }] }), "guest", t)).toBe("name too long");
    expect(errorMessage(new Error("x"), "guest", t)).toBe("<error_generic>");
  });
});

describe("postFailure", () => {
  it("marks a rate-limited message as such (nothing was saved, so it can be sent again later)", () => {
    expect(postFailure(rateLimited)).toBe("rate_limited");
  });
  it("keeps the existing 502 and generic handling", () => {
    expect(postFailure(new ApiError(502, { error: "saved, not processed" }))).toBe("saved_not_started");
    expect(postFailure(new ApiError(500, null))).toBe("failed");
    expect(postFailure(new TypeError("x"))).toBe("failed");
    expect(postFailure(unauthorized)).toBe("unauthorized");
  });
});
