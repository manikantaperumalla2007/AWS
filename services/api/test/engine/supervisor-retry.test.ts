// A supervisor call that fails on an Instinct message (a rate limit, bad JSON)
// leaves pendingDecision on the job; the sweeper retries it each minute and
// ends the job after three failures on the same message.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LlmError } from "@govagent/shared";
import { runSupervisor } from "../../src/engine/supervisor.js";
import { SECOND, World, sup } from "./harness.js";

let w: World;
let jobId: string;
beforeEach(async () => {
  w = await World.create();
  jobId = await w.startJob();
});
afterEach(async () => {
  await w.assertPrivacy();
});

const rateLimited = () => new LlmError("429 Too Many Requests", { provider: "gemini" });

describe("recording the failed call", () => {
  it("records the event, counts attempts on the same event, and clears it on success", async () => {
    w.llm.reply(new LlmError("Gemini HTTP 429", { provider: "gemini", status: 429 }));
    await w.instinctSays("NEED_INPUT[CONFIRM_SUBMIT]: Name: Asha Verma. Submit?");
    const event = await w.event(jobId, "NEED_INPUT");
    expect((await w.job(jobId)).pendingDecision).toMatchObject({ eventSk: event.sk, attempts: 1 });

    w.llm.reply(new LlmError("Gemini HTTP 429", { provider: "gemini", status: 429 }));
    await runSupervisor(w.deps, jobId, event);
    expect((await w.job(jobId)).pendingDecision).toMatchObject({ eventSk: event.sk, attempts: 2 });

    w.llm.reply(sup("reply_to_agent", { to_agent: "confirm" }));
    await runSupervisor(w.deps, jobId, event);
    expect((await w.job(jobId)).pendingDecision).toBeNull();
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "confirm" });
  });

  it("a failed call on DONE is left to the VERIFYING check (no pendingDecision)", async () => {
    w.llm.reply(new LlmError("Gemini HTTP 500", { provider: "gemini", status: 500 }));
    await w.doneWithScreenshots(jobId);
    const job = await w.job(jobId);
    expect(job.status).toBe("VERIFYING");
    expect(job.pendingDecision ?? null).toBeNull();
  });
});

describe("the sweeper's retries", () => {
  async function failedDecision(attempts: number): Promise<string> {
    w.llm.reply(rateLimited());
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
    w.llm.reply(rateLimited());
    await w.instinctSays("NEED_INPUT[CONFIRM_SUBMIT]: Name: Asha Verma; Mobile: 9876543210");
    expect((await w.job(jobId)).pendingDecision).toMatchObject({ attempts: 1 });

    w.clock.advance(61 * SECOND);
    w.llm.reply(rateLimited());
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
    w.llm.reply(rateLimited(), rateLimited(), rateLimited());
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
