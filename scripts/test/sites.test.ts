import { readFile } from "node:fs/promises";
import type { SiteEntry } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import { SITES_FILE } from "../lib/paths.js";
import { readSitesFile, seedSites, validateSites } from "../lib/sites.js";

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
      expect(await readSitesFile()).toEqual(result.sites);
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

  it("rejects a misspelt key instead of dropping the field", () => {
    const result = validateSites([{ ...good, required_feilds: ["consumer_number"] }]);
    expect(result).toEqual({
      ok: false,
      errors: [expect.stringMatching(/^data\/sites\.json\[0\] \(elec_complaint_stateX_providerY\) entry: .*required_feilds/)],
    });
  });

  it("rejects a start_url that is not a web address", () => {
    for (const start_url of ["htp://example.gov.in/complaint", "mailto:help@example.gov.in", "file:///tmp/form.html"]) {
      expect(validateSites([{ ...good, start_url }]), start_url).toEqual({
        ok: false,
        errors: ["data/sites.json[0] (elec_complaint_stateX_providerY) start_url: must start with http:// or https://"],
      });
    }
    expect(validateSites([{ ...good, start_url: "http://example.nic.in" }]).ok).toBe(true);
  });
});

describe("seedSites", () => {
  /** In-memory sites table that records the writes. */
  function fakeTable(existing: string[]) {
    const ids = new Set(existing);
    const calls: string[] = [];
    return {
      ids,
      calls,
      putSite: async (site: SiteEntry) => void (ids.add(site.siteId), calls.push(`put ${site.siteId}`)),
      listSiteIds: async () => [...ids],
      deleteSite: async (siteId: string) => void (ids.delete(siteId), calls.push(`delete ${siteId}`)),
    };
  }
  const sites = (...ids: string[]) => {
    const result = validateSites(ids.map((siteId) => ({ ...good, siteId })));
    if (!result.ok) throw new Error(result.errors.join("; "));
    return result.sites;
  };

  it("upserts every entry and reports table entries that are no longer in the file, without deleting them", async () => {
    const table = fakeTable(["placeholder_site", "real_portal"]);
    expect(await seedSites(table, sites("real_portal", "second_portal"), false)).toEqual(["placeholder_site"]);
    expect(table.calls).toEqual(["put real_portal", "put second_portal"]);
    expect([...table.ids].sort()).toEqual(["placeholder_site", "real_portal", "second_portal"]);
  });

  it("deletes the leftovers only when asked to prune", async () => {
    const table = fakeTable(["placeholder_site", "real_portal"]);
    expect(await seedSites(table, sites("real_portal"), true)).toEqual(["placeholder_site"]);
    expect(table.calls).toEqual(["put real_portal", "delete placeholder_site"]);
    expect([...table.ids]).toEqual(["real_portal"]);
  });

  it("reports nothing when the table matches the file", async () => {
    const table = fakeTable(["real_portal"]);
    expect(await seedSites(table, sites("real_portal"), true)).toEqual([]);
    expect(table.calls).toEqual(["put real_portal"]);
  });
});
