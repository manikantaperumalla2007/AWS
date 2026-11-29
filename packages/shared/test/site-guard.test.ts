import { describe, expect, it } from "vitest";
import { isOfficialUrl, trustedSite } from "../src/site-guard.js";

const sites = [{ siteId: "elec_tg", start_url: "https://tgsouthernpower.org/complaint" }];

describe("isOfficialUrl", () => {
  it.each([
    ["https://www.telangana.gov.in/contact", true],
    ["https://pgportal.gov.in", true],
    ["https://services.india.nic.in/x", true],
    ["http://www.telangana.gov.in", false], // not https
    ["https://www.tsspdcl.com/", false],
    ["https://gov.in.evil.example/", false],
    ["https://evilgov.in/", false],
    ["not a url", false],
  ])("%s -> %s", (url, ok) => {
    expect(isOfficialUrl(url)).toBe(ok);
  });
});

describe("trustedSite", () => {
  it("uses the registry's start_url for a registry site, not the LLM's copy", () => {
    expect(trustedSite({ site_id: "elec_tg", start_url: "https://typo.example/x" }, sites)).toEqual({
      site_id: "elec_tg",
      start_url: "https://tgsouthernpower.org/complaint",
    });
  });

  it("drops an invented address so Instinct finds the official site itself", () => {
    expect(trustedSite({ site_id: null, start_url: "https://www.tsspdcl.com/" }, sites)).toEqual({ site_id: null, start_url: null });
  });

  it("drops a site_id that isn't in the registry", () => {
    expect(trustedSite({ site_id: "made_up", start_url: null }, sites)).toEqual({ site_id: null, start_url: null });
  });

  it("keeps an official government address, and one on a registry site's domain", () => {
    expect(trustedSite({ site_id: null, start_url: "https://www.telangana.gov.in/contact" }, sites).start_url).toBe(
      "https://www.telangana.gov.in/contact",
    );
    expect(trustedSite({ site_id: null, start_url: "https://tgsouthernpower.org/bills" }, sites).start_url).toBe(
      "https://tgsouthernpower.org/bills",
    );
  });
});
