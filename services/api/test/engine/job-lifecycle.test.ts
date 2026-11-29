// Starting a job (the lock race with the sweeper, send failures, what TASK_SENT
// logs) and ending one (the final message's screenshots, releasing the lock).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { JobEventRecord } from "@govagent/shared";
import { MINUTE, PAYMENT_READY, World, readyPlan } from "./harness.js";

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(async () => {
  await w.assertPrivacy();
});

describe("starting a job", () => {
  it("a job queued for minutes that is just taking the lock is not mistaken for a crashed start", async () => {
    const a = await w.startJob();
    const b = await w.startJobForNewUser();
    const c = await w.startJobForNewUser({
      full_name: "Meena Iyer",
      mobile: "9988776655",
      email: "meena.iyer@example.com",
      address: "Plot 7, Lake View",
      consumer_number: "170055554444",
    });
    w.clock.advance(5 * MINUTE);

    // A sweeper tick lands between B's acquireLock and its SENT update.
    const put = w.store.putEvent.bind(w.store);
    let swept = false;
    w.store.putEvent = async (e: JobEventRecord) => {
      await put(e);
      if (!swept && e.kind === "LOCK_ACQUIRED" && e.jobId === b.jobId) {
        swept = true;
        await w.sweep();
      }
    };
    await w.instinctSays(PAYMENT_READY); // A ends: B starts
    expect(swept).toBe(true);
    expect(w.outbound.sent.filter((m) => m.kind === "TASK").map((m) => m.jobId)).toEqual([a, b.jobId]);
    expect(await w.store.getLockHolder()).toBe(b.jobId);
    expect((await w.job(c.jobId)).status).toBe("QUEUED");
  });

  it("a failed event write after the task was queued doesn't fail the job or start another", async () => {
    const put = w.store.putEvent.bind(w.store);
    w.store.putEvent = async (e: JobEventRecord) => {
      if (e.kind === "TASK_SENT") throw new Error("ProvisionedThroughputExceededException");
      await put(e);
    };
    const jobId = await w.startJob();
    const job = await w.job(jobId);
    expect(job.status).toBe("SENT");
    expect(job.lastSentAt).not.toBeNull(); // the silence clock still restarted
    expect(w.outbound.sent.filter((m) => m.kind === "TASK")).toHaveLength(1);
    expect(await w.store.getLockHolder()).toBe(jobId);
    expect(w.log.lines).toContainEqual(
      expect.objectContaining({ level: "warn", message: "sent to instinct, but could not record it", data: expect.objectContaining({ what: "event log" }) }),
    );
  });

  it("SEND_FAILED keeps the request, so 'please try again' re-plans it", async () => {
    w.outbound.failNext = true;
    w.llm.reply(readyPlan());
    await w.userSays("My electricity bill is wrong, please file a complaint");
    const job = [...w.store.jobs.values()][0]!;
    expect(job.failure?.code).toBe("SEND_FAILED");
    expect((await w.store.getConversation(w.conversationId))!.contextStartSk).toBeNull();

    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "Sure. Shall I file the bill complaint again?" }));
    await w.userSays("Please try again");
    const conversation = w.llm.conversation();
    expect(conversation).toContain("My electricity bill is wrong, please file a complaint");
    expect(conversation.at(-1)).toBe("Please try again");
  });

  it("a queued job that can't start, and was ended by another invocation meanwhile, doesn't keep the lock", async () => {
    const first = await w.startJob();
    const otherConv = await w.addConversation(w.userId);
    const second = await w.startJob(otherConv, "Also file one for my other connection");
    await w.store.patchProfile(w.userId, {}, ["consumer_number"]); // the queued task can no longer be filled

    const put = w.store.putEvent.bind(w.store);
    w.store.putEvent = async (e: JobEventRecord) => {
      await put(e);
      if (e.kind === "LOCK_ACQUIRED" && e.jobId === second) w.store.jobs.get(second)!.status = "ABORTED";
    };
    await w.instinctSays(PAYMENT_READY); // the first job ends: the second takes the lock
    expect((await w.job(first)).status).toBe("DONE");
    expect((await w.job(second)).status).toBe("ABORTED");
    expect(await w.store.getLockHolder()).toBeNull();
    expect(await w.assistantTexts(otherConv)).toEqual(["Got it. I'm finishing another request first, then I'll start on yours."]);
  });

  it("TASK_SENT never holds profile values the planner copied into the task text", async () => {
    const jobId = await w.startJobWithPlan(
      { free_text: { complaint: "Consumer 170012345678 (Asha Verma) says the October bill is too high." } },
      "My October bill is too high, please complain",
    );
    const sent = await w.event(jobId, "TASK_SENT");
    expect(sent.text).toContain("Consumer {{consumer_number}} ({{full_name}}) says the October bill is too high.");
    // Instinct still gets the real values.
    expect(w.outbound.last()).toMatchObject({ kind: "TASK" });
    expect(w.outbound.last().text).toContain("Consumer 170012345678 (Asha Verma)");
  });
});

describe("ending a job", () => {
  it("a final message never attaches screenshots filed under another job", async () => {
    const jobId = await w.startJob();
    // e.g. appended by an older version, or a race: another job's image on this job.
    w.store.jobs.get(jobId)!.screenshots.push("jobs/JQQQQ2/other-user.png");
    await w.instinctSays("", `jobs/${jobId}/receipt.png`);
    await w.instinctSays(PAYMENT_READY);
    const final = await w.lastAssistant();
    expect(final.text).toContain("Reference: APP99001");
    expect(final.attachments).toEqual([`jobs/${jobId}/receipt.png`]);
  });

  it("an ending without a stop releases the lock at once and starts the next job; endedAt is set", async () => {
    const a = await w.startJob();
    const b = await w.startJobForNewUser();
    await w.instinctSays(PAYMENT_READY);
    const ended = await w.job(a);
    expect(ended.endedAt).toEqual(expect.any(String));
    expect(ended.stopSentAt ?? null).toBeNull();
    expect(await w.store.getLockHolder()).toBe(b.jobId);
  });
});
