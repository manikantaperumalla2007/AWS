// Guardrail on the website Instinct is sent to. The light router model invents
// plausible addresses (e.g. "www.tsspdcl.com", which doesn't exist), and a
// wrong or look-alike site is where a citizen's details could leak. So the
// task names a website only when we can trust it:
// - a registry site the plan picked: its start_url from our registry, not the LLM's copy;
// - otherwise an https address on an official government domain;
// - otherwise none: the task says "Find the official site for: <authority>".

import type { PlanningOutput, SiteEntry } from "./schemas.js";

const OFFICIAL_HOST = /(^|\.)(gov\.in|nic\.in)$/i;

function host(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** True for https URLs on .gov.in / .nic.in (and their subdomains). */
export function isOfficialUrl(url: string): boolean {
  const h = host(url);
  return h !== null && OFFICIAL_HOST.test(h);
}

/** The plan's site_id / start_url after the guardrail (see the header comment). */
export function trustedSite(
  plan: Pick<PlanningOutput, "site_id" | "start_url">,
  sites: readonly Pick<SiteEntry, "siteId" | "start_url">[],
): { site_id: string | null; start_url: string | null } {
  const registered = plan.site_id ? sites.find((s) => s.siteId === plan.site_id) : undefined;
  if (registered) return { site_id: registered.siteId, start_url: registered.start_url };
  const url = plan.start_url;
  const sameAsRegistry = url !== null && sites.some((s) => host(s.start_url) !== null && host(s.start_url) === host(url));
  return { site_id: null, start_url: url !== null && (isOfficialUrl(url) || sameAsRegistry) ? url : null };
}
