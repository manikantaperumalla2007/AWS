import { LOCK_ITEM_ID, newSortKey, type JobEventRecord } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import { DEDUP_JOB_ID } from "../../src/lib/ports.js";
import { START, sampleJob, setup } from "./helpers.js";

describe("GET /jobs/{jobId}", () => {
  it("returns the job summary with presigned screenshots", async () => {
    const h = setup();
    const job = sampleJob();
    await h.store.createJob(job);
    const res = await h.call("GET /jobs/{jobId}", { params: { jobId: job.jobId } });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json");
    expect(res.body).toEqual({
      jobId: "J7K2Q9",
      conversationId: job.conversationId,
      status: "WAITING_USER",
      plan: {
        task_type: "COMPLAINT",
        goal: "Register a complaint about a wrong electricity bill",
        authority: "Provider Y",
        region: { state: "State X", district: "A", city: "B" },
        site_id: "elec_complaint_stateX_providerY",
        start_url: "https://example.gov.in/complaint",
        flow: ["LOGIN_OTP", "FILL", "SUBMIT"],
        fields_needed: ["full_name", "consumer_number"],
        expected_output: "complaint number and status",
      },
      pending: { type: "OTP", askedAt: "2026-11-29T09:58:00.000Z" },
      counters: { routerExchanges: 2, helpCount: 1, retryCount: 0 },
      stagesSent: ["started", "logging_in"],
      screenshots: [
        { key: "jobs/J7K2Q9/01A.png", url: "https://bucket.example/jobs/J7K2Q9/01A.png?X-Amz-Signature=sig" },
        { key: "jobs/J7K2Q9/01B.jpg", url: "https://bucket.example/jobs/J7K2Q9/01B.jpg?X-Amz-Signature=sig" },
      ],
      result: null,
      failure: null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    });
    // The pending prompt and the plan's free text stay internal.
    expect(res.raw).not.toContain("4821");
    expect(res.raw).not.toContain("twice the usual amount");
  });

  it("returns result and failure as stored, and a null pending", async () => {
    const h = setup();
    await h.store.createJob(
      sampleJob({
        status: "FAILED",
        pending: null,
        screenshots: [],
        result: { reference_id: "CMP-1" },
        failure: { code: "TIMEOUT", reason: "No reply from the website agent for 10 minutes" },
      }),
    );
    const res = await h.call("GET /jobs/{jobId}", { params: { jobId: "J7K2Q9" } });
    expect(res.body).toMatchObject({
      status: "FAILED",
      pending: null,
      screenshots: [],
      result: { reference_id: "CMP-1" },
      failure: { code: "TIMEOUT", reason: "No reply from the website agent for 10 minutes" },
    });
  });

  it("404s for an unknown job", async () => {
    const h = setup();
    const res = await h.call("GET /jobs/{jobId}", { params: { jobId: "JZZZZZ" } });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "job not found" });
  });

  it("never serves the lock item or ids outside the job id pattern", async () => {
    const h = setup();
    await h.store.createJob(sampleJob({ jobId: LOCK_ITEM_ID }));
    await h.store.createJob(sampleJob({ jobId: "j7k2q9" }));
    for (const jobId of [LOCK_ITEM_ID, encodeURIComponent(LOCK_ITEM_ID), "j7k2q9", "J7K", "J7K2Q9J7K2Q9X", "J7K2Q9/events"]) {
      const res = await h.call("GET /jobs/{jobId}", { params: { jobId } });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "job not found" });
    }
  });
});

describe("GET /jobs/{jobId}/events", () => {
  async function withEvents(jobId = "J7K2Q9") {
    const h = setup();
    const events: JobEventRecord[] = [];
    const add = async (from: JobEventRecord["from"], kind: string, text: string, meta: Record<string, unknown> = {}) => {
      h.clock.advance(1000);
      const event: JobEventRecord = { jobId, sk: newSortKey(h.clock.now()), from, kind, text, meta };
      await h.store.putEvent(event);
      events.push(event);
    };
    await add("router", "PLAN", "Register a complaint", { task_type: "COMPLAINT" });
    await add("system", "TASK_SENT", "[JOB J7K2Q9] ... DETAILS: full_name: {{full_name}}");
    await add("user", "USER_REPLY", "OTP: [hidden]", { sensitive: true });
    return { h, events };
  }

  it("returns events as stored, with at taken from the sort key", async () => {
    const { h, events } = await withEvents();
    const res = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "J7K2Q9" } });
    expect(res.status).toBe(200);
    expect(res.body.jobId).toBe("J7K2Q9");
    expect(res.body.cursor).toBe(events[2]!.sk);
    expect(res.body.events).toEqual(
      events.map((e, i) => ({
        sk: e.sk,
        at: new Date(START.getTime() + (i + 1) * 1000).toISOString(),
        from: e.from,
        kind: e.kind,
        text: e.text,
        meta: e.meta,
      })),
    );
  });

  it("returns only events after the cursor, and keeps the cursor when nothing is new", async () => {
    const { h, events } = await withEvents();
    const later = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "J7K2Q9" }, query: { after: events[0]!.sk } });
    expect(later.body.events.map((e: { kind: string }) => e.kind)).toEqual(["TASK_SENT", "USER_REPLY"]);
    const none = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "J7K2Q9" }, query: { after: events[2]!.sk } });
    expect(none.body).toEqual({ jobId: "J7K2Q9", events: [], cursor: events[2]!.sk });
  });

  it("returns an empty log with a null cursor for an id with no events", async () => {
    const h = setup();
    const res = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "JZZZZZ" } });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ jobId: "JZZZZZ", events: [], cursor: null });
  });

  it("serves the UNASSIGNED log of messages that arrived with no active job", async () => {
    const { h } = await withEvents("UNASSIGNED");
    const res = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "UNASSIGNED" } });
    expect(res.body.events).toHaveLength(3);
  });

  it("pages 500 events at a time", async () => {
    const h = setup();
    for (let i = 0; i < 505; i++) {
      h.clock.advance(1);
      await h.store.putEvent({ jobId: "J7K2Q9", sk: newSortKey(h.clock.now()), from: "instinct", kind: "STATUS", text: `s${i}`, meta: {} });
    }
    const first = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "J7K2Q9" } });
    expect(first.body.events).toHaveLength(500);
    const rest = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "J7K2Q9" }, query: { after: first.body.cursor } });
    expect(rest.body.events).toHaveLength(5);
  });

  it("404s for the lock item and malformed ids, and 400s on an oversized cursor", async () => {
    const h = setup();
    await h.store.putEvent({ jobId: LOCK_ITEM_ID, sk: newSortKey(START), from: "system", kind: "X", text: "", meta: {} });
    for (const jobId of [LOCK_ITEM_ID, "lowercase", "AB"]) {
      const res = await h.call("GET /jobs/{jobId}/events", { params: { jobId } });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "job not found" });
    }
    const big = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "J7K2Q9" }, query: { after: "x".repeat(201) } });
    expect(big.status).toBe(400);
  });
});

// Store.claimOnce keeps its idempotency markers in the job-events table under
// the pseudo job id "DEDUP", which matches the job id pattern.
describe("the DEDUP pseudo job", () => {
  it("is not served as a job or as a job log", async () => {
    const h = setup();
    await h.store.claimOnce("wa#sim-01J#0", START.toISOString());
    await h.store.createJob(sampleJob({ jobId: DEDUP_JOB_ID }));

    const events = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "DEDUP" } });
    expect(events.status).toBe(404);
    expect(events.body).toEqual({ error: "job not found" });
    expect(events.raw).not.toContain("wa#");

    const job = await h.call("GET /jobs/{jobId}", { params: { jobId: "DEDUP" } });
    expect(job.status).toBe(404);
    expect(job.body).toEqual({ error: "job not found" });
  });

  it("does not hide UNASSIGNED or a job id that only starts with DEDUP", async () => {
    const h = setup();
    await h.store.putEvent({ jobId: "UNASSIGNED", sk: newSortKey(START), from: "system", kind: "IGNORED", text: "x", meta: {} });
    const unassigned = await h.call("GET /jobs/{jobId}/events", { params: { jobId: "UNASSIGNED" } });
    expect(unassigned.status).toBe(200);
    expect(unassigned.body.events).toHaveLength(1);

    await h.store.createJob(sampleJob({ jobId: "DEDUPX" }));
    expect((await h.call("GET /jobs/{jobId}", { params: { jobId: "DEDUPX" } })).status).toBe(200);
  });
});
