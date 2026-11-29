// Reading, checking and seeding data/sites.json (seed-sites.ts; llm-smoke.ts
// reads it too). Every entry is checked before anything is written, and each
// problem names its array index, so a bad registry never half-seeds the table.

import { readFile } from "node:fs/promises";
import { SiteEntrySchema, type SiteEntry } from "@govagent/shared";
import { SITES_FILE } from "./paths.js";

const SOURCE = "data/sites.json";

// Stricter than the schema the backend reads with: in a hand-edited file a
// misspelt key ("required_feilds") must be an error, not a silently dropped field.
const SeedEntrySchema = SiteEntrySchema.strict();

type SitesValidation = { ok: true; sites: SiteEntry[] } | { ok: false; errors: string[] };

export function validateSites(raw: unknown): SitesValidation {
  if (!Array.isArray(raw)) return { ok: false, errors: [`${SOURCE}: expected a JSON array of site entries`] };
  const errors: string[] = [];
  const sites: SiteEntry[] = [];
  const seen = new Map<string, number>();
  raw.forEach((entry, i) => {
    const id = (entry as { siteId?: unknown } | null)?.siteId;
    const where = `${SOURCE}[${i}]${typeof id === "string" ? ` (${id})` : ""}`;
    const parsed = SeedEntrySchema.safeParse(entry);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        errors.push(`${where} ${issue.path.length ? issue.path.join(".") : "entry"}: ${issue.message}`);
      }
      return;
    }
    // The schema accepts any URL scheme ("htp://", "mailto:"); the agent needs a web address.
    if (!/^https?:\/\//i.test(parsed.data.start_url)) errors.push(`${where} start_url: must start with http:// or https://`);
    const first = seen.get(parsed.data.siteId);
    if (first !== undefined) errors.push(`${where}: duplicate siteId, first at index ${first}`);
    else seen.set(parsed.data.siteId, i);
    sites.push(parsed.data);
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, sites };
}

/** The validated entries of data/sites.json. Throws one error that lists every problem. */
export async function readSitesFile(): Promise<SiteEntry[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(SITES_FILE, "utf8"));
  } catch (err) {
    throw new Error(`Could not read ${SOURCE}: ${(err as Error).message}`);
  }
  const result = validateSites(raw);
  if (!result.ok) throw new Error(`${SOURCE} is invalid (${result.errors.length} problem(s)):\n  ${result.errors.join("\n  ")}`);
  return result.sites;
}

/** The parts of the sites table that seeding uses. */
export interface SiteTable {
  putSite(site: SiteEntry): Promise<void>;
  listSiteIds(): Promise<string[]>;
  deleteSite(siteId: string): Promise<void>;
}

/**
 * Upserts every site, then looks for table entries that are no longer in the
 * file: the router would keep offering them (e.g. the placeholder after the
 * real portal replaces it). They are deleted only with `prune`. Returns their ids.
 */
export async function seedSites(table: SiteTable, sites: SiteEntry[], prune: boolean): Promise<string[]> {
  for (const site of sites) await table.putSite(site);
  const inFile = new Set(sites.map((s) => s.siteId));
  const stale = (await table.listSiteIds()).filter((id) => !inFile.has(id));
  if (prune) for (const id of stale) await table.deleteSite(id);
  return stale;
}
