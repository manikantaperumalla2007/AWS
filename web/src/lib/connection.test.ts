// Run from the repository root: npx vitest run web/src
import { describe, expect, it } from "vitest";
import { accessOf, DEFAULT_API_URL, pickConnection, storagePrefix } from "./connection";

const URL = "https://api.example.test";

describe("pickConnection", () => {
  it("opens as a live guest when no key is set anywhere (no connect screen)", () => {
    const c = pickConnection(null, {});
    expect(c).toEqual({ mode: "live", apiUrl: DEFAULT_API_URL, apiKey: "" });
    expect(accessOf(c)).toBe("guest");
    expect(pickConnection(undefined, { url: URL, key: "  " })).toEqual({ mode: "live", apiUrl: URL, apiKey: "" });
  });

  it("uses a key from the environment", () => {
    const c = pickConnection(null, { url: URL, key: "env-key" });
    expect(c).toEqual({ mode: "live", apiUrl: URL, apiKey: "env-key" });
    expect(accessOf(c)).toBe("owner");
  });

  it("keeps a saved owner key", () => {
    const c = pickConnection({ mode: "live", apiUrl: URL, apiKey: "saved-key" }, {});
    expect(c).toEqual({ mode: "live", apiUrl: URL, apiKey: "saved-key" });
    expect(accessOf(c)).toBe("owner");
  });

  it("lets the environment key replace an older saved key", () => {
    expect(pickConnection({ mode: "live", apiUrl: URL, apiKey: "old" }, { key: "new" }).apiKey).toBe("new");
  });

  it("keeps the offline demo choice, even with a key in the environment", () => {
    const c = pickConnection({ mode: "demo", apiUrl: "", apiKey: "" }, { key: "env-key" });
    expect(accessOf(c)).toBe("demo");
  });

  it("keeps a deliberate 'Use the public version' choice, even with a key in the environment", () => {
    const c = pickConnection({ mode: "live", apiUrl: URL, apiKey: "" }, { url: URL, key: "env-key" });
    expect(c.apiKey).toBe("");
    expect(accessOf(c)).toBe("guest");
  });

  it("ignores a malformed saved record", () => {
    expect(accessOf(pickConnection({ mode: "live", apiKey: 42 }, {}))).toBe("guest");
    expect(accessOf(pickConnection("demo", {}))).toBe("guest");
  });
});

describe("storagePrefix", () => {
  it("keeps guest records apart from the owner's, so a guest never reuses an owner's ids", () => {
    const owner = storagePrefix({ mode: "live", apiUrl: URL, apiKey: "k" });
    const guest = storagePrefix({ mode: "live", apiUrl: URL, apiKey: "" });
    const demo = storagePrefix({ mode: "demo", apiUrl: "", apiKey: "" });
    // The owner's shelf is unchanged, so chats saved before this version are still found.
    expect(owner).toBe("saathi.live.");
    expect(new Set([owner, guest, demo]).size).toBe(3);
  });
});
