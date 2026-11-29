import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { SITES_FILE } from "../lib/paths.js";
import { validateSites } from "../lib/sites.js";

const good = {
  siteId: "elec_complaint_stateX_providerY",
  authority: "Provider Y",
  region: { state: "State X", districts: ["A"] },
  task_types: ["COMPLAINT"],
  start_url: "https://example.gov.in/complaint",
};

describe("validateSites", () => {
  it("accepts the repo's data/sites.json (the Appendix A placeholder)", async () => {
    const result = validateSites(JSON.parse(await readFile(SITES_FILE, "utf8")));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sites.map((s) => s.siteId)).toEqual(["elec_complaint_stateX_providerY"]);
      expect(result.sites[0]!.required_fields).toEqual(["full_name", "mobile", "consumer_number"]);
    }
  });

  it("fills schema defaults", () => {
    const result = validateSites([good]);
    expect(result).toMatchObject({ ok: true, sites: [{ steps: [], required_fields: [], notes: "", worksFromInstinct: false }] });
  });

  it("names the index and siteId of every bad entry", () => {
    const result = validateSites([good, { ...good, siteId: "bad id", start_url: "not a url" }, { authority: "" }]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.startsWith("data/sites.json[1] (bad id) siteId:"))).toBe(true);
      expect(result.errors.some((e) => e.startsWith("data/sites.json[1] (bad id) start_url:"))).toBe(true);
      expect(result.errors.some((e) => e.startsWith("data/sites.json[2] siteId:"))).toBe(true);
      expect(result.errors.every((e) => !e.startsWith("data/sites.json[0]"))).toBe(true);
    }
  });

  it("rejects duplicates, non-arrays and invalid required field names", () => {
    expect(validateSites([good, good])).toEqual({
      ok: false,
      errors: ["data/sites.json[1] (elec_complaint_stateX_providerY): duplicate siteId, first at index 0"],
    });
    expect(validateSites({ sites: [] })).toEqual({ ok: false, errors: ["data/sites.json: expected a JSON array of site entries"] });
    expect(validateSites([{ ...good, required_fields: ["Full Name"] }]).ok).toBe(false);
  });
});
