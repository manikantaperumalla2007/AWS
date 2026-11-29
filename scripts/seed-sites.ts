// Seeds govagent-sites from data/sites.json (PRD Section 4, Phase 3 / 6).
//
//   npm run seed-sites -- --dry-run   # validate only, no AWS calls
//   npm run seed-sites                # validate, then upsert every entry
//
// Every entry is validated with SiteEntrySchema before anything is written.
// Upserts keep each site's logged improvisations (DynamoStore.putSite).
// Table names come from the GovAgentStack outputs (or GOVAGENT_*_TABLE_NAME).

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoStore } from "../services/api/src/lib/store-dynamo.js";
import { loadLocalEnv } from "./lib/env-file.js";
import { SITES_FILE } from "./lib/paths.js";
import { validateSites } from "./lib/sites.js";
import { awsRegion, requireOutputs } from "./lib/stack.js";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean", default: false } } });

  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(SITES_FILE, "utf8"));
  } catch (err) {
    throw new Error(`Could not read data/sites.json: ${(err as Error).message}`);
  }
  const result = validateSites(raw);
  if (!result.ok) {
    for (const e of result.errors) console.error(`  ${e}`);
    throw new Error(`data/sites.json is invalid (${result.errors.length} problem(s)); nothing was written.`);
  }
  console.log(`data/sites.json: ${result.sites.length} valid site(s): ${result.sites.map((s) => s.siteId).join(", ")}`);
  if (values["dry-run"]) return console.log("Dry run: nothing written.");

  await loadLocalEnv();

  const t = await requireOutputs(
    "UsersTableName",
    "ConversationsTableName",
    "MessagesTableName",
    "JobsTableName",
    "JobEventsTableName",
    "SitesTableName",
  );
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: awsRegion() }), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const store = new DynamoStore(
    {
      users: t.UsersTableName,
      conversations: t.ConversationsTableName,
      messages: t.MessagesTableName,
      jobs: t.JobsTableName,
      jobEvents: t.JobEventsTableName,
      sites: t.SitesTableName,
    },
    doc,
  );
  for (const site of result.sites) {
    await store.putSite(site);
    console.log(`upserted ${site.siteId} into ${t.SitesTableName}`);
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(`seed-sites: ${(err as Error).message}`);
    process.exit(1);
  },
);
