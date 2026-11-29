// Review fixes for applying supervisor decisions: spec-2 (blocked final message),
// spec-4 / conc-12 (stuck loop), conc-4 (stale decisions), spec-10 (failure after
// a question), conc-15 (open question cancelled), spec-6 (failures keep the
// request), and the pendingDecision record the sweeper retries from.

import { afterEach, describe, expect, it } from "vitest";
import { LlmError, type LlmRequest } from "@govagent/shared";
import { runSupervisor } from "../../src/engine/supervisor.js";
import { DONE_JSON, SECOND, World, sup } from "./harness.js";

let w: World;
let jobId: string;
afterEach(async () => {
  await w.assertPrivacy();
});

async function start(): Promise<void> {
  w = await World.create();
  jobId = await w.startJob();
}

/** DONE, then its two screenshots: the supervisor runs when the second arrives. */
async function doneWithScreenshots(done = DONE_JSON): Promise<void> {
  await w.instinctSays(`DONE: ${done}`);
  await w.instinctSays("", `jobs/${jobId}/form.png`);
  await w.instinctSays("", `jobs/${jobId}/confirmation.png`);
}

describe("messages to the user (spec-2)", () => {
  it("{{field}} in the final message is filled for the user; the job log keeps the placeholder", async () => {
    await start();
    w.llm.reply(
      sup("final_to_user", {
        verified: true,
        to_user: "Done! Complaint CMP-2026-7781 is filed for consumer number {{consumer_number}}. Screenshots attached for your records.",
      }),
    );
    await doneWithScreenshots(DONE_JSON.replace('"notes":""', '"notes":"consumer 170012345678"'));
    expect((await w.job(jobId)).status).toBe("DONE");
    expect((await w.lastAssistant()).text).toBe(
      "Done! Complaint CMP-2026-7781 is filed for consumer number 170012345678. Screenshots attached for your records.",
    );
    expect((await w.event(jobId, "FINAL_TO_USER")).text).toContain("consumer number {{consumer_number}}");
    expect(await w.kinds(jobId)).not.toContain("LEAK_BLOCKED");
  });

  it("a final message the leak check blocks still gives the user the reference number", async () => {
    await start();
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Your router complaint is filed: CMP-2026-7781." }));
    await doneWithScreenshots();
    const final = await w.lastAssistant();
    expect(final.text).toBe("It's done. Your reference number is CMP-2026-7781. Screenshots are attached for your records.");
    expect(final.attachments).toEqual([`jobs/${jobId}/form.png`, `jobs/${jobId}/confirmation.png`]);
    expect((await w.job(jobId)).status).toBe("DONE");
    expect(await w.kinds(jobId)).toContain("LEAK_BLOCKED");
  });

  it("a blocked final message on a failure says it couldn't finish", async () => {
    await start();
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "FAILED: the JSON said ACCOUNT_LOCKED." }));
    await w.instinctSays("FAILED: ACCOUNT_LOCKED too many attempts");
    expect((await w.lastAssistant()).text).toBe("I couldn't finish this on the website. Message me when you want me to try again.");
    expect((await w.job(jobId)).failure).toEqual({ code: "ACCOUNT_LOCKED", reason: "too many attempts" });
  });

  it("a question shows the user's own values; vault-only placeholders are dropped; the log keeps placeholders", async () => {
    await start();
    w.llm.reply(sup("ask_user", { to_user: "I'll use the Aadhaar {{aadhaar}} saved with the website. Is {{mobile}} still your number?" }));
    await w.instinctSays("NEED_INPUT[INFO]: confirm the registered mobile");
    expect((await w.lastAssistant()).text).toBe("I'll use the Aadhaar saved with the website. Is 9876543210 still your number?");
    expect((await w.event(jobId, "ASK_USER")).text).toBe("I'll use the Aadhaar saved with the website. Is {{mobile}} still your number?");
    expect((await w.job(jobId)).pending?.promptToUser).toBe("I'll use the Aadhaar saved with the website. Is {{mobile}} still your number?");
  });
});

describe("stuck after 8 exchanges (spec-4, conc-12)", () => {
  it("'keep trying' to the stuck question reaches Instinct, with 4 more exchanges before asking again", async () => {
    await start();
    for (let i = 1; i <= 8; i++) {
      w.llm.reply(sup("reply_to_agent", { to_agent: `Answer ${i}` }));
      await w.instinctSays(`NEED_INPUT[INFO]: question ${i}`);
    }
    w.llm.reply(sup("reply_to_agent", { to_agent: "Answer 9" }));
    await w.instinctSays("NEED_INPUT[INFO]: question 9");
    expect((await w.event(jobId, "ASK_USER")).meta).toMatchObject({ forced: true });

    w.llm.reply(sup("reply_to_agent", { to_agent: "Keep going: choose the first option" }));
    await w.userSays("Keep trying please");
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "Keep going: choose the first option" });
    let job = await w.job(jobId);
    expect(job.status).toBe("RUNNING");
    expect(job.counters.routerExchanges).toBe(5);
    expect((await w.event(jobId, "SUPERVISOR")).meta).toMatchObject({ action: "reply_to_agent", keepTrying: true });

    for (let i = 10; i <= 12; i++) {
      w.llm.reply(sup("reply_to_agent", { to_agent: `Answer ${i}` }));
      await w.instinctSays(`NEED_INPUT[INFO]: question ${i}`);
    }
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "Answer 12" });
    w.llm.reply(sup("reply_to_agent", { to_agent: "Answer 13" }));
    await w.instinctSays("NEED_INPUT[INFO]: question 13");
    job = await w.job(jobId);
    expect(job.status).toBe("WAITING_USER");
    expect((await w.lastAssistant()).text).toBe("I'm stuck going back and forth with the website. Should I keep trying, or stop here?");
  });
});

describe("stale decisions (conc-4)", () => {
  it("a decision made while the job ended meanwhile is logged stale and not applied", async () => {
    await start();
    const complete = w.llm.complete.bind(w.llm);
    w.llm.complete = async (req: LlmRequest) => {
      const res = await complete(req);
      await w.store.updateJob(jobId, { status: "FAILED" }, w.clock.now().toISOString()); // e.g. the sweeper timed it out
      return res;
    };
    w.llm.reply(sup("reply_to_agent", { to_agent: "Please continue." }));
    const sent = w.outbound.sent.length;
    await w.instinctSays("Still there? The session will expire soon.");
    expect(w.outbound.sent).toHaveLength(sent);
    expect((await w.event(jobId, "SUPERVISOR")).meta).toMatchObject({ action: "reply_to_agent", stale: true });
    expect(await w.kinds(jobId)).not.toContain("REPLY_TO_AGENT");
  });

  it("two supervisors on one VERIFYING job: the slower decision is dropped", async () => {
    await start();
    await w.instinctSays('DONE: {"result":"ok","reference_id":"","page_url":"","screenshots":["confirmation"],"notes":""}');
    w.clock.advance(61 * SECOND);
    // While the sweeper's call is in flight, the screenshot arrives and inbound runs its own supervisor.
    const complete = w.llm.complete.bind(w.llm);
    let fired = false;
    w.llm.complete = async (req: LlmRequest) => {
      if (!fired) {
        fired = true;
        await w.instinctSays("", `jobs/${jobId}/confirmation.png`); // takes reply 1
      }
      return complete(req); // the sweeper's call takes reply 2
    };
    w.llm.reply(
      sup("final_to_user", { verified: true, to_user: "It's filed. Screenshots attached for your records." }),
      sup("reply_to_agent", { to_agent: "Please open the status page and get the reference number." }),
    );
    await w.sweep();
    expect((await w.job(jobId)).status).toBe("DONE");
    expect(w.outbound.sent.filter((m) => m.kind === "REPLY")).toHaveLength(0);
    const decisions = (await w.events(jobId)).filter((e) => e.kind === "SUPERVISOR").map((e) => e.meta);
    expect(decisions).toEqual([
      expect.objectContaining({ action: "final_to_user" }),
      expect.objectContaining({ action: "reply_to_agent", stale: true }),
    ]);
  });
});

describe("failure reported before a question (spec-10)", () => {
  it("FAILED -> ask_user -> 'yes stop' -> final (not verified) ends FAILED with Instinct's code", async () => {
    await start();
    w.llm.reply(sup("ask_user", { to_user: "Your account on the website is locked. Should I stop here?" }));
    await w.instinctSays("FAILED: ACCOUNT_LOCKED too many wrong attempts");
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "Okay, I've stopped. You can unlock the account on the website." }));
    await w.userSays("yes stop");
    const job = await w.job(jobId);
    expect(job.status).toBe("FAILED");
    expect(job.failure).toEqual({ code: "ACCOUNT_LOCKED", reason: "too many wrong attempts" });
  });

  it("a failure Instinct got past (a DONE came later) doesn't make the job FAILED", async () => {
    await start();
    w.llm.reply(sup("reply_to_agent", { to_agent: "Please try once more." }));
    await w.instinctSays("FAILED: SITE_DOWN 503");
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "It's filed, but I couldn't see the confirmation page." }));
    await doneWithScreenshots();
    const job = await w.job(jobId);
    expect(job.status).toBe("DONE");
    expect(job.failure).toBeNull();
  });
});

describe("an open question (conc-15)", () => {
  it("a reply to an unrelated Instinct message keeps the user's question open; their answer reaches the supervisor", async () => {
    await start();
    w.llm.reply(sup("ask_user", { to_user: "Which category: billing or meter?" }));
    await w.instinctSays("NEED_INPUT[CHOICE]: Category? billing / meter");
    w.llm.reply(sup("reply_to_agent", { to_agent: "Please wait, asking the user." }));
    await w.instinctSays("Still there? The session will expire soon.");
    let job = await w.job(jobId);
    expect(job.status).toBe("WAITING_USER");
    expect(job.pending).toMatchObject({ type: "ROUTER_QUESTION", promptToUser: "Which category: billing or meter?" });

    w.llm.reply(sup("reply_to_agent", { to_agent: "Choose billing." }));
    await w.userSays("billing");
    expect((w.llm.input(-1)["latest_event"] as { kind: string }).kind).toBe("USER_ANSWER");
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "Choose billing." });
    job = await w.job(jobId);
    expect(job.status).toBe("RUNNING");
    expect(job.pending).toBeNull();
  });
});

describe("a failure invites a retry (spec-6)", () => {
  it("a FAILED final keeps the request in the planning context", async () => {
    await start();
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "The electricity website is down right now. Try again in an hour." }));
    await w.instinctSays("FAILED: SITE_DOWN Portal returns 503 after 3 retries");
    expect((await w.store.getConversation(w.conversationId))!.contextStartSk).toBeNull();

    w.llm.reply({ status: "clarify", message_to_user: "Shall I file the bill complaint again?", language: "en" });
    await w.userSays("I'm ready now, please try again");
    const convo = (w.llm.input(-1)["conversation"] as Array<{ text: string }>).map((m) => m.text);
    expect(convo[0]).toBe("My electricity bill is wrong, please file a complaint");
    expect(convo.at(-1)).toBe("I'm ready now, please try again");
  });
});

describe("supervisor LLM failure (pendingDecision, retried by the sweeper)", () => {
  it("records the event, counts attempts on the same event, and clears it on success", async () => {
    await start();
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
    await start();
    w.llm.reply(new LlmError("Gemini HTTP 500", { provider: "gemini", status: 500 }));
    await doneWithScreenshots();
    const job = await w.job(jobId);
    expect(job.status).toBe("VERIFYING");
    expect(job.pendingDecision ?? null).toBeNull();
  });
});
