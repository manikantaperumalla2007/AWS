// MemoryStore stands in for DynamoStore in the engine and HTTP tests, so it has
// to follow the same rules. These are the ones that are easy to get wrong in
// memory: DynamoDB updates set only what they are given, and a put replaces
// the item with the same key.

import type { JobEventRecord, JobRecord, SiteEntry } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import { DEDUP_JOB_ID, QUOTA_JOB_ID } from "../src/lib/ports.js";
import { MemoryStore } from "../src/lib/store-memory.js";

const AT = "2026-11-29T10:00:00.000Z";
const LATER = "2026-11-29T10:05:00.000Z";

function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    jobId: "J7K2Q9",
    conversationId: "c1",
    userId: "u1",
    status: "RUNNING",
    plan: {} as JobRecord["plan"],
    pending: null,
    counters: { routerExchanges: 0, helpCount: 0, retryCount: 0 },
    screenshots: [],
    result: null,
    failure: null,
    stagesSent: [],
    chatStartSk: null,
    sentAt: AT,
    lastInstinctAt: null,
    lastUserAt: AT,
    lastStageAt: null,
    verifyingSince: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

const event = (sk: string, text: string): JobEventRecord => ({ jobId: "J7K2Q9", sk, from: "system", kind: "STAGE", text, meta: {} });

const site: SiteEntry = {
  siteId: "elec_x",
  authority: "Provider Y",
  region: { state: "State X", districts: ["A"] },
  task_types: ["COMPLAINT"],
  start_url: "https://example.gov.in/complaint",
  steps: ["Open"],
  required_fields: ["full_name"],
  upload_limits: "JPG, 20-100 KB",
  notes: "OTP goes to registered mobile",
  worksFromInstinct: false,
};

describe("MemoryStore follows DynamoStore", () => {
  it("updateJob leaves an attribute alone when the patch value is undefined, and stores null", async () => {
    const store = new MemoryStore();
    await store.createJob(job({ pending: { type: "OTP", promptToUser: "p", askedAt: AT } }));
    const updated = await store.updateJob("J7K2Q9", { status: undefined, lastUserAt: undefined, pending: null }, LATER, ["RUNNING"]);
    expect(updated).toMatchObject({ status: "RUNNING", lastUserAt: AT, pending: null, updatedAt: LATER });
    // The status is still there for the next conditional update.
    expect(await store.updateJob("J7K2Q9", { status: "DONE" }, LATER, ["RUNNING"])).toMatchObject({ status: "DONE" });
  });

  it("putEvent replaces an event with the same sort key instead of adding a second one", async () => {
    const store = new MemoryStore();
    await store.putEvent(event("s2", "first"));
    await store.putEvent(event("s1", "earlier"));
    await store.putEvent(event("s2", "second"));
    expect((await store.listEvents("J7K2Q9")).map((e) => [e.sk, e.text])).toEqual([
      ["s1", "earlier"],
      ["s2", "second"],
    ]);
  });

  it("claimOnce keeps its markers with the job events, under the DEDUP pseudo job", async () => {
    const store = new MemoryStore();
    expect(await store.claimOnce("wa#3EB0ABC#0", AT)).toBe(true);
    expect(await store.claimOnce("msg#c1#s1", LATER)).toBe(true);
    expect(await store.claimOnce("wa#3EB0ABC#0", LATER)).toBe(false);
    expect(await store.listEvents(DEDUP_JOB_ID)).toEqual([
      { jobId: "DEDUP", sk: "msg#c1#s1", at: LATER },
      { jobId: "DEDUP", sk: "wa#3EB0ABC#0", at: AT },
    ]);
  });

  it("consumeQuota counts up to the limit under the QUOTA pseudo job, then refuses without counting", async () => {
    const store = new MemoryStore();
    const key = "2026-11-30#ip#203.0.113.7#jobs";
    expect(await store.consumeQuota(key, 2, AT)).toBe(true);
    expect(await store.consumeQuota(key, 2, LATER)).toBe(true);
    expect(await store.consumeQuota(key, 2, LATER)).toBe(false);
    expect(await store.consumeQuota("other", 0, AT)).toBe(false);
    expect(await store.listEvents(QUOTA_JOB_ID)).toEqual([{ jobId: "QUOTA", sk: key, n: 2, at: LATER }]);
    // A higher limit (another counter's) lets it go on.
    expect(await store.consumeQuota(key, 3, LATER)).toBe(true);
  });

  it("putSite sets only the attributes it is given and keeps logged improvisations", async () => {
    const store = new MemoryStore();
    const improvisation = { at: AT, jobId: "J7K2Q9", text: "closed a popup" };
    await store.putSite(site);
    await store.appendImprovisation("elec_x", improvisation);

    const { upload_limits: _omitted, ...rest } = site;
    await store.putSite({ ...rest, authority: "Provider Z", notes: undefined, improvisations: [] } as unknown as SiteEntry);
    expect(await store.getSite("elec_x")).toEqual({ ...site, authority: "Provider Z", improvisations: [improvisation] });
  });

  it("putSite seeds improvisations only for a site that has none", async () => {
    const store = new MemoryStore();
    const seeded = { at: AT, jobId: "J0", text: "used site search" };
    await store.putSite({ ...site, improvisations: [seeded] } as SiteEntry);
    expect((await store.getSite("elec_x"))?.improvisations).toEqual([seeded]);
    await store.putSite({ ...site, improvisations: [] } as SiteEntry);
    expect((await store.getSite("elec_x"))?.improvisations).toEqual([seeded]);
  });
});
