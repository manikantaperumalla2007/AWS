// Which job an Instinct message belongs to: after a stop the ended job keeps the
// lock until Instinct is quiet, a message sent before the holder's task is
// ignored, an image goes to the job it was filed under, and with no job to mask
// the text with, the text is not stored.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DONE_JSON, MINUTE, PAYMENT_READY, SECOND, World, sup } from "./harness.js";

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(async () => {
  await w.assertPrivacy();
});

describe("late messages and the next user's job", () => {
  it("STOP answer after a timeout stays on the ended job; the next user's task waits until Instinct is quiet", async () => {
    const a = await w.startJob();
    const b = await w.startJobForNewUser();
    expect((await w.job(b.jobId)).status).toBe("QUEUED");

    w.clock.advance(11 * MINUTE);
    await w.sweep();
    const ended = await w.job(a);
    expect(ended.failure?.code).toBe("TIMEOUT");
    expect(ended.endedAt).not.toBeNull();
    expect(ended.stopSentAt).toBe(ended.endedAt);
    // STOP for A, but no TASK for B yet: the lock drains.
    expect(w.outbound.sent.map((m) => [m.kind, m.jobId])).toEqual([
      ["TASK", a],
      ["STOP", a],
    ]);
    expect(await w.store.getLockHolder()).toBe(a);

    w.clock.advance(20 * SECOND);
    await w.instinctSays("FAILED: USER_DECLINED Stopped as you asked. I had entered Asha Verma, 9876543210.");
    const ignored = await w.event(a, "IGNORED");
    expect(ignored.text).toContain("I had entered {{full_name}}, {{mobile}}.");
    expect(ignored.meta).toMatchObject({ kinds: ["FAILED"], reason: "job_ended", status: "FAILED" });
    expect(w.llm.requests).toHaveLength(2); // the two plans; no supervisor call for anyone
    expect((await w.job(b.jobId)).status).toBe("QUEUED");
    expect(await w.events(b.jobId)).not.toContainEqual(expect.objectContaining({ kind: "FAILED" }));

    // Quiet for a full minute after Instinct's last message, not after the stop.
    w.clock.advance(50 * SECOND);
    await w.sweep();
    expect(await w.store.getLockHolder()).toBe(a);
    w.clock.advance(11 * SECOND);
    await w.sweep();
    expect((await w.event(a, "LOCK_RELEASED")).meta).toMatchObject({ drained: true });
    expect(await w.store.getLockHolder()).toBe(b.jobId);
    expect(w.outbound.last()).toMatchObject({ kind: "TASK", jobId: b.jobId });
    expect((await w.job(b.jobId)).status).toBe("SENT");
  });

  it("an Instinct that keeps talking after the stop holds the lock for five minutes at most", async () => {
    const a = await w.startJob();
    const b = await w.startJobForNewUser();
    w.clock.advance(11 * MINUTE);
    await w.sweep();
    expect(w.outbound.last()).toMatchObject({ kind: "STOP", jobId: a });

    // Never a quiet minute: a message every 30 seconds.
    for (let i = 0; i < 9; i++) {
      w.clock.advance(30 * SECOND);
      await w.instinctSays("STATUS: still closing the tabs for Asha Verma");
      await w.sweep();
    }
    expect(await w.store.getLockHolder()).toBe(a); // 4.5 minutes after the stop
    expect((await w.job(b.jobId)).status).toBe("QUEUED");

    w.clock.advance(30 * SECOND);
    await w.instinctSays("STATUS: still closing the tabs");
    await w.sweep();
    expect((await w.event(a, "LOCK_RELEASED")).meta).toMatchObject({ drained: true, capped: true });
    expect(await w.store.getLockHolder()).toBe(b.jobId);
    expect(w.outbound.last()).toMatchObject({ kind: "TASK", jobId: b.jobId });
    // All ten messages stayed on the ended job, masked.
    const late = (await w.events(a)).filter((e) => e.kind === "IGNORED");
    expect(late).toHaveLength(10);
    expect(late[0]!.text).toBe("STATUS: still closing the tabs for {{full_name}}");
    expect(await w.kinds(b.jobId)).not.toContain("STATUS");
  });

  it("a late DONE and screenshot for a timed-out job never reach the next user's job or chat", async () => {
    const a = await w.startJob();
    const b = await w.startJobForNewUser();
    w.clock.advance(11 * MINUTE);
    await w.sweep();

    w.clock.advance(30 * SECOND);
    await w.instinctSays("", `jobs/${a}/confirmation.png`);
    await w.instinctSays(`DONE: ${DONE_JSON}`);
    const jobA = await w.job(a);
    expect(jobA.status).toBe("FAILED");
    expect(jobA.screenshots).toEqual([`jobs/${a}/confirmation.png`]);
    expect((await w.event(a, "IMAGE")).meta).toMatchObject({ late: true, reason: "job_ended" });
    expect((await w.event(a, "IGNORED")).meta).toMatchObject({ kinds: ["DONE"] });

    w.clock.advance(61 * SECOND);
    await w.sweep();
    expect(await w.store.getLockHolder()).toBe(b.jobId);
    await w.instinctSays("", `jobs/${b.jobId}/b.png`);
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Filed. Complaint number B-1." }));
    await w.instinctSays('DONE: {"result":"ok","reference_id":"B-1","screenshots":["confirmation"]}');
    const jobB = await w.job(b.jobId);
    expect(jobB.status).toBe("DONE");
    expect(jobB.result).toMatchObject({ reference_id: "B-1" });
    expect(jobB.screenshots).toEqual([`jobs/${b.jobId}/b.png`]);
    expect((await w.lastAssistant(b.conversationId)).attachments).toEqual([`jobs/${b.jobId}/b.png`]);
  });

  it("a message WhatsApp-stamped before the holder's task was sent is ignored, without its text", async () => {
    await w.startJob();
    const b = await w.startJobForNewUser();
    const beforeB = w.clock.now().toISOString();
    w.clock.advance(MINUTE);
    await w.instinctSays(PAYMENT_READY); // A ends without a stop: B starts at once
    expect((await w.job(b.jobId)).status).toBe("SENT");

    w.clock.advance(10 * SECOND);
    await w.instinctSays("NEED_INPUT[CONFIRM_SUBMIT]: Name: Asha Verma; Mobile: 9876543210", undefined, { receivedAt: beforeB });
    const ignored = await w.event("UNASSIGNED", "IGNORED");
    expect(ignored.text).toBe("[not stored]");
    expect(ignored.meta).toMatchObject({ reason: "before_task", kinds: ["NEED_INPUT[CONFIRM_SUBMIT]"], lockHolder: b.jobId });
    expect((await w.job(b.jobId)).status).toBe("SENT");
    expect(w.llm.requests).toHaveLength(2);
  });

  it("an image filed under another job goes to that job; under an unknown job it is ignored", async () => {
    const a = await w.startJob();
    const b = await w.startJobForNewUser();
    await w.instinctSays(PAYMENT_READY);
    await w.instinctSays("STATUS: opening the site");
    expect((await w.job(b.jobId)).status).toBe("RUNNING");

    await w.instinctSays("", `jobs/${a}/receipt.png`);
    expect((await w.job(a)).screenshots).toEqual([`jobs/${a}/receipt.png`]);
    expect((await w.event(a, "IMAGE")).meta).toMatchObject({ late: true, reason: "other_job" });
    expect((await w.job(b.jobId)).screenshots).toEqual([]);

    await w.instinctSays("", "jobs/JZZZZZ/x.png");
    expect((await w.event("UNASSIGNED", "IGNORED")).meta).toMatchObject({ reason: "unknown_job", s3Key: "jobs/JZZZZZ/x.png" });
    expect((await w.job(b.jobId)).screenshots).toEqual([]);

    // The bridge's folder before its first send names no job: the holder keeps the image.
    await w.instinctSays("", "jobs/UNASSIGNED/y.png");
    expect((await w.job(b.jobId)).screenshots).toEqual(["jobs/UNASSIGNED/y.png"]);
  });
});

describe("with no job to mask it with, the text is not stored", () => {
  it("Instinct's echo of the user's details after the lock is released is logged without its text", async () => {
    await w.startJob();
    w.clock.advance(11 * MINUTE);
    await w.sweep();
    w.clock.advance(61 * SECOND);
    await w.sweep();
    expect(await w.store.getLockHolder()).toBeNull();

    const echo = "NEED_INPUT[CONFIRM_SUBMIT]: Name: Asha Verma; Mobile: 9876543210; Consumer: 170012345678";
    await w.instinctSays(echo);
    const ignored = await w.event("UNASSIGNED", "IGNORED");
    expect(ignored.text).toBe("[not stored]");
    expect(ignored.meta).toEqual({
      waMessageId: "wamid.1",
      length: echo.length,
      kinds: ["NEED_INPUT[CONFIRM_SUBMIT]"],
      s3Key: null,
      lockHolder: null,
      reason: "no_job",
    });
    // afterEach: no profile value in any job event, UNASSIGNED included.
  });
});
