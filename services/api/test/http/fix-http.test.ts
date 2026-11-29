// Regression test: the DEDUP pseudo job (Store.claimOnce idempotency markers, kept in
// govagent-job-events under jobId "DEDUP") is not served as a job or a job log.

import { newSortKey } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import { DEDUP_JOB_ID } from "../../src/lib/store-dynamo.js";
import { START, sampleJob, setup } from "./helpers.js";

describe("DEDUP is not a job", () => {
  it("GET /jobs/DEDUP and GET /jobs/DEDUP/events are 404", async () => {
    const h = setup();
    // What DynamoStore.claimOnce leaves in the job-events table (MemoryStore keeps claims elsewhere).
    await h.store.putEvent({ jobId: DEDUP_JOB_ID, sk: "wa#sim-01J#0", from: "system", kind: "DEDUP", text: "", meta: {} });
    await h.store.createJob(sampleJob({ jobId: DEDUP_JOB_ID }));

    const events = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "DEDUP" } });
    expect(events.status).toBe(404);
    expect(events.body).toEqual({ error: "job not found" });
    expect(events.raw).not.toContain("wa#");

    const job = await h.call("GET /jobs/{jobId}", { params: { jobId: "DEDUP" } });
    expect(job.status).toBe(404);
    expect(job.body).toEqual({ error: "job not found" });
  });

  it("still serves UNASSIGNED and ordinary job ids", async () => {
    const h = setup();
    await h.store.putEvent({ jobId: "UNASSIGNED", sk: newSortKey(START), from: "system", kind: "IGNORED", text: "x", meta: {} });
    const unassigned = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "UNASSIGNED" } });
    expect(unassigned.status).toBe(200);
    expect(unassigned.body.events).toHaveLength(1);

    await h.store.createJob(sampleJob({ jobId: "DEDUPX" }));
    expect((await h.call("GET /jobs/{jobId}", { params: { jobId: "DEDUPX" } })).status).toBe(200);
  });
});
