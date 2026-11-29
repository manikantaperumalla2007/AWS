// Seeds govagent-sites from data/sites.json (PRD Section 4, Phase 3 / 6).
//
//   npm run seed-sites -- --dry-run   # validate only, no AWS calls
//   npm run seed-sites                # validate, then upsert every entry
//   npm run seed-sites -- --prune     # also delete table entries that are not in the file
//
// Upserts keep each site's logged improvisations (DynamoStore.putSite). An
// entry removed from the file stays in the table, and in the router's
// registry, until --prune; without it the leftovers are only listed.
// Table names come from the GovAgentStack outputs (or GOVAGENT_*_TABLE_NAME).

import { parseArgs } from "node:util";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoStore } from "../services/api/src/lib/store-dynamo.js";
import { run } from "./lib/cli.js";
import { loadLocalEnv } from "./lib/env-file.js";
import { readSitesFile, seedSites } from "./lib/sites.js";
import { awsRegion, requireOutputs } from "./lib/stack.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { "dry-run": { type: "boolean", default: false }, prune: { type: "boolean", default: false } },
  });

  const sites = await readSitesFile();
  console.log(`data/sites.json: ${sites.length} valid site(s): ${sites.map((s) => s.siteId).join(", ")}`);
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

  const stale = await seedSites(
    {
      putSite: (site) => store.putSite(site),
      listSiteIds: async () => (await store.listSites()).map((s) => s.siteId),
      deleteSite: async (siteId) => void (await doc.send(new DeleteCommand({ TableName: t.SitesTableName, Key: { siteId } }))),
    },
    sites,
    values.prune,
  );
  console.log(`upserted ${sites.length} site(s) into ${t.SitesTableName}`);
  if (stale.length === 0) return;
  console.log(
    values.prune
      ? `deleted ${stale.join(", ")} (not in data/sites.json)`
      : `WARNING: ${stale.join(", ")} still in the table but not in data/sites.json, so the router still offers ` +
          `${stale.length === 1 ? "it" : "them"}. Delete with: npm run seed-sites -- --prune`,
  );
}

run("seed-sites", main);
