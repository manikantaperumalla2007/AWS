import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LlmError } from "@govagent/shared";
import { DONE_JSON, MINUTE, PROFILE, SECOND, World, readyPlan, sup } from "./harness.js";

let w: World;
let jobId: string;
beforeEach(async () => {
  w = await World.create();
  jobId = await w.startJob();
});
afterEach(async () => {
  await w.assertPrivacy();
});

describe("sweeper", () => {
  it("DONE without screenshots: the sweeper runs the supervisor after 60 s", async () => {
    await w.instinctSays(`DONE: ${DONE_JSON}`);
    w.clock.advance(30 * SECOND);
    await w.sweep();
    expect((await w.job(jobId)).status).toBe("VERIFYING");
    expect(w.llm.requests).toHaveLength(1);

    w.clock.advance(31 * SECOND);
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Filed. Complaint number CMP-2026-7781." }));
    await w.sweep();
    expect(w.llm.input(-1)).toMatchObject({ latest_event: { kind: "DONE" }, screenshots_count: 0 });
    const job = await w.job(jobId);
    expect(job.status).toBe("DONE");
    // Its own counter: retryCount stays free for the supervisor's one retry after a FAILED.
    expect(job.counters).toMatchObject({ verifyAttempts: 1, retryCount: 0 });
    expect(await w.store.getLockHolder()).toBeNull();
  });

  it("VERIFYING: three failed sweeper attempts, then FAILED with the error template", async () => {
    await w.instinctSays(`DONE: ${DONE_JSON}`);
    w.llm.reply(
      new LlmError("down", { provider: "gemini" }),
      new LlmError("down", { provider: "gemini" }),
      new LlmError("down", { provider: "gemini" }),
    );
    for (let i = 0; i < 3; i++) {
      w.clock.advance(MINUTE);
      await w.sweep();
      expect((await w.job(jobId)).status).toBe("VERIFYING");
    }
    w.clock.advance(MINUTE);
    await w.sweep();
    const job = await w.job(jobId);
    expect(job.status).toBe("FAILED");
    expect(job.failure?.code).toBe("VERIFY_FAILED");
    expect((await w.lastAssistant()).text).toBe("Sorry, something went wrong on my side. Please try again in a minute.");
    expect(w.llm.requests).toHaveLength(4);
  });

  it("10 minutes of Instinct silence: FAILED TIMEOUT, stop sent, plain message, lock released once Instinct is quiet", async () => {
    await w.instinctSays("STATUS: opening the site");
    w.clock.advance(9 * MINUTE);
    await w.sweep();
    expect((await w.job(jobId)).status).toBe("RUNNING");

    w.clock.advance(2 * MINUTE);
    await w.sweep();
    const job = await w.job(jobId);
    expect(job.status).toBe("FAILED");
    expect(job.failure).toEqual({ code: "TIMEOUT", reason: "No reply from the website agent for 10 minutes" });
    expect(w.outbound.last()).toMatchObject({ kind: "STOP", text: "Please stop this job." });
    expect((await w.lastAssistant()).text).toBe(
      "The website stopped responding, so I've stopped for now. Message me when you want me to try again.",
    );
    // The lock drains: Instinct may still answer the stop.
    expect(await w.store.getLockHolder()).toBe(jobId);
    w.clock.advance(61 * SECOND);
    await w.sweep();
    expect(await w.store.getLockHolder()).toBeNull();
    expect(await w.kinds(jobId)).toEqual(expect.arrayContaining(["TIMEOUT", "STOP_SENT", "LOCK_RELEASED"]));
  });

  it("SENT with no reply at all also times out, keeping the request for a retry", async () => {
    w.clock.advance(11 * MINUTE);
    await w.sweep();
    expect((await w.job(jobId)).failure?.code).toBe("TIMEOUT");
    expect((await w.store.getConversation(w.conversationId))!.contextStartSk).toBeNull();
  });

  it("15 minutes waiting on the user: FAILED USER_TIMEOUT with timeout_user", async () => {
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to ******3210");
    w.clock.advance(14 * MINUTE);
    await w.sweep();
    expect((await w.job(jobId)).status).toBe("WAITING_USER");

    w.clock.advance(2 * MINUTE);
    await w.sweep();
    const job = await w.job(jobId);
    expect(job.status).toBe("FAILED");
    expect(job.failure?.code).toBe("USER_TIMEOUT");
    expect(job.pending).toBeNull();
    expect((await w.lastAssistant()).text).toBe(
      "I didn't hear back, so I've stopped. Just message me when you're ready to try again.",
    );
    expect(w.outbound.last().kind).toBe("STOP");
    expect(await w.store.getLockHolder()).toBe(jobId); // draining
    w.clock.advance(61 * SECOND);
    await w.sweep();
    expect(await w.store.getLockHolder()).toBeNull();
  });

  it("RUNNING with no stage change for 3 minutes: slow stage, once", async () => {
    await w.instinctSays("STATUS: opening the site");
    w.clock.advance(2 * MINUTE);
    await w.instinctSays("STATUS: still loading");
    await w.sweep();
    expect(await w.assistantTexts()).toEqual(["On it, opening the website now."]);

    w.clock.advance(MINUTE + SECOND);
    await w.instinctSays("STATUS: page is loading slowly");
    await w.sweep();
    expect((await w.assistantTexts()).at(-1)).toBe("The website's slow today, still working on it.");
    expect((await w.job(jobId)).stagesSent).toEqual(["started", "slow"]);

    w.clock.advance(4 * MINUTE);
    await w.instinctSays("STATUS: still loading");
    await w.sweep();
    expect((await w.assistantTexts()).filter((t) => t.includes("slow today"))).toHaveLength(1);

    // Later stages still go out after "slow".
    await w.instinctSays("STATUS: filling the form");
    expect((await w.assistantTexts()).at(-1)).toBe("Filling in your details...");
  });

  it("stale lock (held by a finished job) is released and the queued job starts", async () => {
    const otherConv = await w.addConversation(await w.addUser({ ...PROFILE }));
    w.llm.reply(readyPlan());
    await w.userSays("my bill is wrong", otherConv);
    const queued = (await w.store.getConversation(otherConv))!.activeJobId!;
    expect((await w.job(queued)).status).toBe("QUEUED");

    // The first job ended without releasing the lock (e.g. a crash).
    w.store.jobs.get(jobId)!.status = "DONE";
    await w.sweep();
    expect(await w.store.getLockHolder()).toBe(jobId); // Instinct may still be finishing it
    w.clock.advance(61 * SECOND);
    await w.sweep();
    expect((await w.event(jobId, "LOCK_RELEASED")).meta).toMatchObject({ stale: true });
    expect(await w.store.getLockHolder()).toBe(queued);
    expect((await w.job(queued)).status).toBe("SENT");
    expect(w.outbound.last()).toMatchObject({ jobId: queued, kind: "TASK" });
  });

  it("a lock pointing at a missing job is released", async () => {
    w.store.jobs.delete(jobId);
    await w.sweep();
    expect(await w.store.getLockHolder()).toBeNull();
  });

  it("a QUEUED job holding the lock for over 2 minutes is treated as stale", async () => {
    // tryStartJob crashed between taking the lock and sending the task.
    const job = await w.job(jobId);
    w.store.jobs.set("JSTUCK", { ...job, jobId: "JSTUCK", status: "QUEUED", conversationId: "conv-x" });
    w.store.lock = { activeJobId: "JSTUCK" };
    w.clock.advance(MINUTE);
    await w.sweep();
    expect(await w.store.getLockHolder()).toBe("JSTUCK"); // may still be starting

    w.clock.advance(2 * MINUTE);
    await w.sweep();
    expect((await w.event("JSTUCK", "LOCK_RELEASED")).meta).toMatchObject({ stale: true });
    expect(await w.store.getLockHolder()).toBeNull();
  });

  it("an orphaned QUEUED job is ended SUPERSEDED after the claim grace period", async () => {
    const orphan = structuredClone(await w.job(jobId));
    w.store.jobs.set("JORPHN", { ...orphan, jobId: "JORPHN", status: "QUEUED", createdAt: w.clock.now().toISOString() });
    await w.store.releaseLock(jobId, "x");
    w.store.jobs.get(jobId)!.status = "DONE";
    await w.sweep();
    expect((await w.job("JORPHN")).status).toBe("QUEUED"); // creator may still be claiming it
    w.clock.advance(2 * MINUTE);
    await w.sweep();
    const job = await w.job("JORPHN");
    expect(job.status).toBe("ABORTED");
    expect(job.failure?.code).toBe("SUPERSEDED");
  });
});

describe("the silence clock and the user's own delay", () => {
  it("an OTP answered after 10.5 minutes is not killed as Instinct silence right after it is forwarded", async () => {
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    w.clock.advance(10 * MINUTE + 30 * SECOND);
    await w.sweep();
    w.secrets.push("482913");
    await w.userSays("482913");
    expect(w.outbound.last()).toMatchObject({ kind: "OTP" });
    expect((await w.job(jobId)).lastSentAt).not.toBeNull();

    w.clock.advance(20 * SECOND);
    await w.sweep();
    const job = await w.job(jobId);
    expect(job.status).toBe("RUNNING");
    expect(w.outbound.last().kind).toBe("OTP");
    // Nor is "the website's slow today" sent just because the user took a while.
    expect(job.stagesSent).not.toContain("slow");

    // Ten minutes after the forward with no word from Instinct: now it times out.
    w.clock.advance(10 * MINUTE);
    await w.sweep();
    expect((await w.job(jobId)).failure?.code).toBe("TIMEOUT");
  });
});

describe("verification attempts", () => {
  it("the sweeper's verification doesn't use up the retry the supervisor may give a later FAILED", async () => {
    await w.instinctSays(`DONE: ${DONE_JSON}`);
    w.clock.advance(61 * SECOND);
    w.llm.reply(sup("reply_to_agent", { to_agent: "Please check the status page for the complaint number." }));
    await w.sweep();
    expect((await w.job(jobId)).status).toBe("RUNNING");

    w.llm.reply(sup("reply_to_agent", { to_agent: "Please try once more." }));
    await w.instinctSays("FAILED: SITE_DOWN Portal returns 503");
    expect(w.llm.input(-1)["counters"]).toMatchObject({ retryCount: 0 });
  });
});

describe("timeouts that invite a retry keep the request", () => {
  it("after USER_TIMEOUT, 'try again' is planned with the original request", async () => {
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    w.clock.advance(16 * MINUTE);
    await w.sweep();
    expect((await w.job(jobId)).failure?.code).toBe("USER_TIMEOUT");

    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "Sure. Shall I file the bill complaint again?" }));
    await w.userSays("I'm ready now, please try again");
    const conversation = w.llm.conversation();
    expect(conversation).toContain("My electricity bill is wrong, please file a complaint");
    expect(conversation.at(-1)).toBe("I'm ready now, please try again");
  });

  it("after VERIFY_FAILED the request is kept too", async () => {
    await w.instinctSays(`DONE: ${DONE_JSON}`);
    w.llm.reply(...[1, 2, 3].map(() => new LlmError("down", { provider: "gemini" })));
    for (let i = 0; i < 4; i++) {
      w.clock.advance(MINUTE);
      await w.sweep();
    }
    expect((await w.job(jobId)).failure?.code).toBe("VERIFY_FAILED");
    expect((await w.store.getConversation(w.conversationId))!.contextStartSk).toBeNull();
  });
});

describe("an ended job left holding the lock and its conversation", () => {
  it("the sweeper releases both once Instinct is quiet; planning starts after the job's messages", async () => {
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    w.secrets.push("482913");
    const otpSk = await w.userSays("482913");
    // endJob died right after its status write.
    const at = w.clock.now().toISOString();
    await w.store.updateJob(jobId, { status: "DONE", endedAt: at }, at);

    await w.sweep();
    expect(await w.store.getLockHolder()).toBe(jobId); // Instinct may still be finishing
    w.clock.advance(61 * SECOND);
    await w.sweep();
    expect(await w.store.getLockHolder()).toBeNull();
    const conversation = (await w.store.getConversation(w.conversationId))!;
    expect(conversation.activeJobId).toBeNull();
    expect(conversation.contextStartSk).toBe(otpSk);

    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "Glad to help! Anything else?" }));
    await w.userSays("thanks");
    expect(w.llm.conversation()).toEqual(["thanks"]);
  });
});
