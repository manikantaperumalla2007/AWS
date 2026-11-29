// Validation of data/sites.json for seed-sites.ts. Every entry is checked
// before anything is written, and each problem names its array index, so a
// bad registry never half-seeds the table.

import { SiteEntrySchema, type SiteEntry } from "@govagent/shared";

export type SitesValidation = { ok: true; sites: SiteEntry[] } | { ok: false; errors: string[] };

export function validateSites(raw: unknown, source = "data/sites.json"): SitesValidation {
  if (!Array.isArray(raw)) return { ok: false, errors: [`${source}: expected a JSON array of site entries`] };
  const errors: string[] = [];
  const sites: SiteEntry[] = [];
  const seen = new Map<string, number>();
  raw.forEach((entry, i) => {
    const id = (entry as { siteId?: unknown } | null)?.siteId;
    const where = `${source}[${i}]${typeof id === "string" ? ` (${id})` : ""}`;
    const parsed = SiteEntrySchema.safeParse(entry);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        errors.push(`${where} ${issue.path.length ? issue.path.join(".") : "entry"}: ${issue.message}`);
      }
      return;
    }
    const first = seen.get(parsed.data.siteId);
    if (first !== undefined) errors.push(`${where}: duplicate siteId, first at index ${first}`);
    else seen.set(parsed.data.siteId, i);
    sites.push(parsed.data);
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, sites };
}
