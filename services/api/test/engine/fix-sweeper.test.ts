// Review fixes for the sweeper: the silence clock after a slow user answer,
// failed supervisor calls, the separate verification counter, timeouts that
// keep the request, and an ended job left holding the lock and conversation.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LlmError } from "@govagent/shared";
import { DONE_JSON, MINUTE, SECOND, World, readyPlan, sup } from "./harness.js";

let w: World;
let jobId: string;
beforeEach(async () => {
  w = await World.create();
  jobId = await w.startJob();
});
afterEach(async () => {
  await w.assertPrivacy();
});

describe("silence clock (spec-1, conc-3)", () => {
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

describe("failed supervisor calls (conc-8)", () => {
  async function failedDecision(attempts: number): Promise<string> {
    w.llm.reply(new LlmError("429 Too Many Requests", { provider: "gemini" }));
    await w.instinctSays("NEED_INPUT[CONFIRM_SUBMIT]: Name: Asha Verma; Mobile: 9876543210");
    // runSupervisor records the event that still needs a decision; set it here so the test
    // pins the sweeper's side of the contract.
    const event = await w.event(jobId, "NEED_INPUT");
    const now = w.clock.now().toISOString();
    await w.store.updateJob(jobId, { pendingDecision: { eventSk: event.sk, since: now, attempts } }, now);
    return event.sk;
  }

  it("the sweeper retries the decision a minute after the failure", async () => {
    await failedDecision(1);
    w.clock.advance(30 * SECOND);
    await w.sweep();
    expect(w.llm.requests).toHaveLength(2); // the plan and the failed call

    w.clock.advance(31 * SECOND);
    w.llm.reply(sup("reply_to_agent", { to_agent: "confirm" }));
    await w.sweep();
    expect(w.llm.requests).toHaveLength(3);
    expect(w.llm.input(-1)["latest_event"]).toMatchObject({ kind: "NEED_INPUT", meta: { needType: "CONFIRM_SUBMIT" } });
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "confirm" });
    expect((await w.job(jobId)).status).toBe("RUNNING");
  });

  it("after three failed calls on one message the job ends FAILED with the error template, keeping the request", async () => {
    await failedDecision(3);
    w.clock.advance(61 * SECOND);
    await w.sweep();
    const job = await w.job(jobId);
    expect(job.status).toBe("FAILED");
    expect(job.failure?.code).toBe("SUPERVISOR_FAILED");
    expect((await w.lastAssistant()).text).toBe("Sorry, something went wrong on my side. Please try again in a minute.");
    expect(w.outbound.last()).toMatchObject({ kind: "STOP" });
    expect(await w.store.getLockHolder()).toBe(jobId); // draining after the stop
    expect((await w.store.getConversation(w.conversationId))!.contextStartSk).toBeNull();
    expect(w.llm.requests).toHaveLength(2);
  });

  it("end to end: a 429 on CONFIRM_SUBMIT is retried each minute until a call works", async () => {
    const limited = () => new LlmError("429 Too Many Requests", { provider: "gemini" });
    w.llm.reply(limited());
    await w.instinctSays("NEED_INPUT[CONFIRM_SUBMIT]: Name: Asha Verma; Mobile: 9876543210");
    expect((await w.job(jobId)).pendingDecision).toMatchObject({ attempts: 1 });

    w.clock.advance(61 * SECOND);
    w.llm.reply(limited());
    await w.sweep();
    expect((await w.job(jobId)).pendingDecision).toMatchObject({ attempts: 2 });

    w.clock.advance(61 * SECOND);
    w.llm.reply(sup("reply_to_agent", { to_agent: "confirm" }));
    await w.sweep();
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "confirm" });
    const job = await w.job(jobId);
    expect(job.pendingDecision).toBeNull();
    expect(job.status).toBe("RUNNING");
  });

  it("end to end: three 429s on one message end the job instead of a misleading TIMEOUT later", async () => {
    const limited = () => new LlmError("429 Too Many Requests", { provider: "gemini" });
    w.llm.reply(limited(), limited(), limited());
    await w.instinctSays("NEED_INPUT[CHOICE]: Which category? 1) Billing 2) Meter");
    for (let i = 0; i < 3; i++) {
      w.clock.advance(61 * SECOND);
      await w.sweep();
    }
    const job = await w.job(jobId);
    expect(job.failure?.code).toBe("SUPERVISOR_FAILED");
    expect(w.llm.requests).toHaveLength(4); // the plan and three supervisor calls
  });

  it("a pending decision whose event is gone is dropped", async () => {
    const now = w.clock.now().toISOString();
    await w.store.updateJob(jobId, { pendingDecision: { eventSk: "missing", since: now, attempts: 1 } }, now);
    w.clock.advance(61 * SECOND);
    await w.sweep();
    const job = await w.job(jobId);
    expect(job.pendingDecision).toBeNull();
    expect(job.status).toBe("SENT");
  });
});

describe("verification counter (spec-13, conc-11)", () => {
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

describe("timeouts that invite a retry keep the request (spec-6)", () => {
  it("after USER_TIMEOUT, 'try again' is planned with the original request", async () => {
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    w.clock.advance(16 * MINUTE);
    await w.sweep();
    expect((await w.job(jobId)).failure?.code).toBe("USER_TIMEOUT");

    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "Sure. Shall I file the bill complaint again?" }));
    await w.userSays("I'm ready now, please try again");
    const conversation = (w.llm.input(-1)["conversation"] as Array<{ text: string }>).map((m) => m.text);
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

  it("after an Instinct TIMEOUT the request is kept too", async () => {
    w.clock.advance(11 * MINUTE);
    await w.sweep();
    expect((await w.job(jobId)).failure?.code).toBe("TIMEOUT");
    expect((await w.store.getConversation(w.conversationId))!.contextStartSk).toBeNull();
  });
});

describe("an ended job left holding the lock and its conversation (conc-9)", () => {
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
    expect((w.llm.input(-1)["conversation"] as Array<{ text: string }>).map((m) => m.text)).toEqual(["thanks"]);
  });
});
