import { describe, expect, it } from "vitest";
import { newJobId, newSortKey } from "../src/ids.js";

describe("newJobId", () => {
  it("is J plus five characters that can't be misread on a phone (no 0/O, 1/I/L)", () => {
    for (let i = 0; i < 200; i++) expect(newJobId()).toMatch(/^J[2-9A-HJKMNP-Z]{5}$/);
  });
});

describe("newSortKey", () => {
  it('is "<ISO timestamp>#<ulid>" and sorts by time', () => {
    const first = newSortKey(new Date("2026-11-29T10:00:00.000Z"));
    const later = newSortKey(new Date("2026-11-29T10:00:00.001Z"));
    expect(first).toMatch(/^2026-11-29T10:00:00\.000Z#[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(first < later).toBe(true);
  });

  it("differs for two keys made at the same instant", () => {
    const at = new Date("2026-11-29T10:00:00.000Z");
    expect(newSortKey(at)).not.toBe(newSortKey(at));
  });
});
