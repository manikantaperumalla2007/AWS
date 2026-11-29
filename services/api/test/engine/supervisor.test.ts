import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LlmError, SUPERVISOR_SYSTEM_PROMPT, type JobEventRecord, type LlmRequest } from "@govagent/shared";
import { DONE_JSON, SECOND, World, readyPlan, sup } from "./harness.js";

let w: World;
let jobId: string;
beforeEach(async () => {
  w = await World.create();
  jobId = await w.startJob();
});
afterEach(async () => {
  await w.assertPrivacy();
});

describe("reply_to_agent", () => {
  it("CHOICE: placeholders are filled in the outbound reply but not in the REPLY_TO_AGENT event", async () => {
    w.llm.reply(sup("reply_to_agent", { to_agent: "Choose 'Billing'. Registered mobile: {{mobile}}, vault ID: {{aadhaar}}" }));
    await w.instinctSays("NEED_INPUT[CHOICE]: Category? 1) Billing 2) Supply");

    expect(w.llm.requests[1]!.system).toBe(SUPERVISOR_SYSTEM_PROMPT);
    const input = w.llm.input(-1);
    expect(input["latest_event"]).toMatchObject({ from: "instinct", kind: "NEED_INPUT", meta: { needType: "CHOICE" } });
    expect(input["profile_fields"]).toContain("mobile");

    expect(w.outbound.last()).toMatchObject({
      jobId,
      kind: "REPLY",
      text: "Choose 'Billing'. Registered mobile: 9876543210, vault ID: use the one saved in your vault",
    });
    const ev = await w.event(jobId, "REPLY_TO_AGENT");
    expect(ev).toMatchObject({ from: "router", text: "Choose 'Billing'. Registered mobile: {{mobile}}, vault ID: {{aadhaar}}" });
    expect((await w.event(jobId, "SUPERVISOR")).meta).toMatchObject({ action: "reply_to_agent", attempts: 1 });
    const job = await w.job(jobId);
    expect(job.counters.routerExchanges).toBe(1);
    expect(job.status).toBe("RUNNING");
  });

  it("a placeholder missing from the profile: need_details + ROUTER_QUESTION; the answer is saved and the reply sent", async () => {
    w.llm.reply(sup("reply_to_agent", { to_agent: "The meter number is {{meter_number}}" }));
    await w.instinctSays("NEED_INPUT[INFO]: What is the meter number?");
    const sentBefore = w.outbound.sent.length;

    let job = await w.job(jobId);
    expect(w.outbound.sent).toHaveLength(sentBefore);
    expect(job.status).toBe("WAITING_USER");
    expect(job.pending?.type).toBe("ROUTER_QUESTION");
    expect((await w.lastAssistant()).text).toBe("To do this I need a few details: meter number. Can you send them?");
    expect((await w.event(jobId, "ASK_USER")).meta).toMatchObject({ missingFields: ["meter_number"] });
    expect(job.counters.routerExchanges).toBe(0);

    // The user answers; the extractor saves it, then the supervisor's placeholder fills.
    w.llm.reply({ values: { meter_number: "MTR-445566" } }, sup("reply_to_agent", { to_agent: "The meter number is {{meter_number}}" }));
    await w.userSays("it is MTR-445566");
    expect((await w.store.getUser(w.userId))!.profile["meter_number"]).toBe("MTR-445566");
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "The meter number is MTR-445566" });
    // The answer is logged, and shown to the supervisor, as a placeholder.
    expect((await w.event(jobId, "USER_ANSWER")).text).toBe("it is {{meter_number}}");
    expect(JSON.stringify(w.llm.input(-1))).not.toContain("MTR-445566");
    job = await w.job(jobId);
    expect(job.status).toBe("RUNNING");
  });

  it("CONFIRM_SUBMIT: submitting stage, and echoed values reach the supervisor only as placeholders", async () => {
    await w.instinctSays("STATUS: filling the complaint form");
    w.llm.reply(sup("reply_to_agent", { to_agent: "confirm" }));
    await w.instinctSays(
      "NEED_INPUT[CONFIRM_SUBMIT]: Name: Asha Verma; Mobile: 9876543210; Consumer no: 170012345678; Complaint: bill too high",
    );
    const job = await w.job(jobId);
    expect(job.stagesSent).toEqual(["started", "filling", "submitting"]);
    expect((await w.assistantTexts()).slice(-2)).toEqual(["Filling in your details...", "Submitting it now..."]);
    const latest = w.llm.input(-1)["latest_event"] as { text: string };
    expect(latest.text).toBe(
      "NEED_INPUT[CONFIRM_SUBMIT]: Name: {{full_name}}; Mobile: {{mobile}}; Consumer no: {{consumer_number}}; Complaint: bill too high",
    );
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "confirm" });
  });

  it("FAILED SITE_DOWN retried once counts a retry", async () => {
    w.llm.reply(sup("reply_to_agent", { to_agent: "Please try once more." }));
    await w.instinctSays("FAILED: SITE_DOWN the page shows 503");
    const job = await w.job(jobId);
    expect(job.counters).toMatchObject({ routerExchanges: 1, retryCount: 1 });
    expect(job.status).toBe("RUNNING");
  });
});

describe("code-enforced limits", () => {
  it("the third HELP stops Instinct without calling the supervisor", async () => {
    w.llm.reply(sup("reply_to_agent", { to_agent: "Try the site search." }), sup("reply_to_agent", { to_agent: "Try the menu." }));
    await w.instinctSays("NEED_INPUT[HELP]: can't find the complaint page");
    await w.instinctSays("NEED_INPUT[HELP]: still stuck");
    const calls = w.llm.requests.length;
    await w.instinctSays("NEED_INPUT[HELP]: stuck again");
    expect(w.llm.requests).toHaveLength(calls);
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "Please stop and reply FAILED: UNKNOWN with what you tried." });
    expect((await w.event(jobId, "LIMIT_FORCED")).meta).toMatchObject({ limit: "helpCount", value: 3 });
    expect((await w.job(jobId)).counters.helpCount).toBe(3);
  });

  it("after 8 router exchanges a reply_to_agent becomes ask_user with the stuck message", async () => {
    for (let i = 1; i <= 8; i++) {
      w.llm.reply(sup("reply_to_agent", { to_agent: `Answer ${i}` }));
      await w.instinctSays(`NEED_INPUT[INFO]: question ${i}`);
    }
    expect((await w.job(jobId)).counters.routerExchanges).toBe(8);
    const sent = w.outbound.sent.length;

    w.llm.reply(sup("reply_to_agent", { to_agent: "Answer 9" }));
    await w.instinctSays("NEED_INPUT[INFO]: question 9");
    expect(w.outbound.sent).toHaveLength(sent);
    const job = await w.job(jobId);
    expect(job.status).toBe("WAITING_USER");
    expect(job.pending?.type).toBe("ROUTER_QUESTION");
    expect((await w.lastAssistant()).text).toBe(
      "I'm stuck going back and forth with the website. Should I keep trying, or stop here?",
    );
    expect((await w.event(jobId, "SUPERVISOR")).meta).toMatchObject({ action: "reply_to_agent", forced: true });
    expect((await w.event(jobId, "LIMIT_FORCED")).meta).toMatchObject({ limit: "routerExchanges", value: 8 });
  });

  it("the third HELP counts as the one retry, so the supervisor sees the FAILED it asks for as already retried", async () => {
    w.llm.reply(sup("reply_to_agent", { to_agent: "Try the site search." }), sup("reply_to_agent", { to_agent: "Try the menu." }));
    await w.instinctSays("NEED_INPUT[HELP]: can't find the complaint form");
    await w.instinctSays("NEED_INPUT[HELP]: still can't find it");
    await w.instinctSays("NEED_INPUT[HELP]: stuck again");
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "Please stop and reply FAILED: UNKNOWN with what you tried." });
    expect((await w.job(jobId)).counters.retryCount).toBe(1);

    w.llm.reply(sup("final_to_user", { verified: false, to_user: "I couldn't find the complaint form on the website." }));
    await w.instinctSays("FAILED: UNKNOWN tried search and menus");
    expect(w.llm.input(-1)["counters"]).toMatchObject({ helpCount: 3, retryCount: 1 });
  });

  it("'keep trying' to the stuck question reaches Instinct, with 4 more exchanges before asking again", async () => {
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

describe("DONE, FAILED, abort", () => {
  it("DONE -> VERIFYING -> screenshots arrive -> final_to_user -> DONE with all screenshots, lock and conversation released", async () => {
    await w.instinctSays(`DONE: ${DONE_JSON}`);
    let job = await w.job(jobId);
    expect(job.status).toBe("VERIFYING");
    expect(job.verifyingSince).not.toBeNull();
    expect(job.result).toMatchObject({ reference_id: "CMP-2026-7781", screenshots: ["form", "confirmation"] });
    expect(w.llm.requests).toHaveLength(1); // waits for the screenshots

    await w.instinctSays("", "jobs/J1/form.png");
    expect(w.llm.requests).toHaveLength(1); // 1 of 2
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Your complaint is filed. Complaint number CMP-2026-7781. Screenshots attached for your records." }));
    await w.instinctSays("", "jobs/J1/confirmation.png");

    const input = w.llm.input(-1);
    expect(input["latest_event"]).toMatchObject({ kind: "DONE" });
    expect(input["screenshots_count"]).toBe(2);

    job = await w.job(jobId);
    expect(job.status).toBe("DONE");
    expect(job.failure).toBeNull();
    expect(job.result).toMatchObject({ reference_id: "CMP-2026-7781" });
    expect(await w.store.getLockHolder()).toBeNull();
    const final = await w.lastAssistant();
    expect(final.text).toBe("Your complaint is filed. Complaint number CMP-2026-7781. Screenshots attached for your records.");
    expect(final.attachments).toEqual(["jobs/J1/form.png", "jobs/J1/confirmation.png"]);
    const conv = await w.store.getConversation(w.conversationId);
    expect(conv!.activeJobId).toBeNull();
    expect(conv!.contextStartSk).toBe(final.sk);
    const kinds = await w.kinds(jobId);
    expect(kinds.slice(-3)).toEqual(["SUPERVISOR", "FINAL_TO_USER", "LOCK_RELEASED"]);

    // "thanks" afterwards is planned on its own, not as the old task.
    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "Glad to help! Anything else?" }));
    await w.userSays("thanks");
    expect(w.llm.conversation()).toEqual(["thanks"]);
  });

  it("DONE with its screenshots already in: verified right away", async () => {
    await w.instinctSays("", "jobs/J1/a.png");
    await w.instinctSays("", "jobs/J1/b.png");
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Filed. Complaint number CMP-2026-7781." }));
    await w.instinctSays(`DONE: ${DONE_JSON}`);
    expect((await w.job(jobId)).status).toBe("DONE");
  });

  it("DONE with a missing reference: supervisor asks Instinct, job back to RUNNING", async () => {
    await w.instinctSays("", "jobs/J1/a.png");
    w.llm.reply(sup("reply_to_agent", { to_agent: "Please check the status page for the complaint number." }));
    await w.instinctSays('DONE: {"result":"submitted","reference_id":"","screenshots":["confirmation"]}');
    const job = await w.job(jobId);
    expect(job.status).toBe("RUNNING");
    expect(job.verifyingSince).toBeNull();
  });

  it("unparseable DONE keeps the raw text for the supervisor", async () => {
    w.llm.reply(sup("none"));
    await w.instinctSays("", "jobs/J1/a.png");
    await w.instinctSays("DONE: complaint filed, number CMP-1");
    expect((await w.job(jobId)).result).toEqual({ raw: "complaint filed, number CMP-1" });
  });

  it("FAILED -> final_to_user (not verified) -> job FAILED with the failure code", async () => {
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "The electricity website is down right now. Try again in an hour." }));
    await w.instinctSays("FAILED: SITE_DOWN Portal returns 503 after 3 retries");
    const job = await w.job(jobId);
    expect(job.status).toBe("FAILED");
    expect(job.failure).toEqual({ code: "SITE_DOWN", reason: "Portal returns 503 after 3 retries" });
    expect(await w.store.getLockHolder()).toBeNull();
    expect((await w.event(jobId, "FINAL_TO_USER")).text).toBe("The electricity website is down right now. Try again in an hour.");
  });

  it("a FAILED final keeps the request in the planning context, so 'try again' re-plans it", async () => {
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "The electricity website is down right now. Try again in an hour." }));
    await w.instinctSays("FAILED: SITE_DOWN Portal returns 503 after 3 retries");
    expect((await w.store.getConversation(w.conversationId))!.contextStartSk).toBeNull();

    w.llm.reply({ status: "clarify", message_to_user: "Shall I file the bill complaint again?", language: "en" });
    await w.userSays("I'm ready now, please try again");
    const convo = w.llm.conversation();
    expect(convo[0]).toBe("My electricity bill is wrong, please file a complaint");
    expect(convo.at(-1)).toBe("I'm ready now, please try again");
  });

  it("FAILED -> ask_user -> 'yes stop' -> final (not verified) ends FAILED with Instinct's code", async () => {
    w.llm.reply(sup("ask_user", { to_user: "Your account on the website is locked. Should I stop here?" }));
    await w.instinctSays("FAILED: ACCOUNT_LOCKED too many wrong attempts");
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "Okay, I've stopped. You can unlock the account on the website." }));
    await w.userSays("yes stop");
    const job = await w.job(jobId);
    expect(job.status).toBe("FAILED");
    expect(job.failure).toEqual({ code: "ACCOUNT_LOCKED", reason: "too many wrong attempts" });
  });

  it("a failure Instinct got past (a DONE came later) doesn't make the job FAILED", async () => {
    w.llm.reply(sup("reply_to_agent", { to_agent: "Please try once more." }));
    await w.instinctSays("FAILED: SITE_DOWN 503");
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "It's filed, but I couldn't see the confirmation page." }));
    await w.doneWithScreenshots(jobId);
    const job = await w.job(jobId);
    expect(job.status).toBe("DONE");
    expect(job.failure).toBeNull();
  });

  it("a final message on a job Instinct hasn't finished also stops Instinct, and the lock drains", async () => {
    w.llm.reply(sup("ask_user", { to_user: "The website has two offices listed, North or South. Which is yours?" }));
    await w.instinctSays("NEED_INPUT[CHOICE]: Select office: 1) North 2) South");
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "Okay, I've stopped. Message me if you want to try again." }));
    await w.userSays("never mind, please stop");
    expect((await w.job(jobId)).status).toBe("DONE");
    expect((await w.lastAssistant()).text).toBe("Okay, I've stopped. Message me if you want to try again.");
    expect(w.outbound.last()).toMatchObject({ kind: "STOP", text: "Please stop this job." });
    // Instinct may still be on the website: the next job waits until it is quiet.
    expect(await w.store.getLockHolder()).toBe(jobId);
    w.clock.advance(61 * SECOND);
    await w.sweep();
    expect(await w.store.getLockHolder()).toBeNull();
  });

  it("a final message after Instinct was sent back to work (a retry) stops it too", async () => {
    w.llm.reply(sup("reply_to_agent", { to_agent: "Please try once more." }));
    await w.instinctSays("FAILED: SITE_DOWN the page shows 503");
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "The website keeps failing, so I've stopped for now." }));
    await w.instinctSays("The page is still loading. Should I keep waiting?");
    const job = await w.job(jobId);
    expect(job.status).toBe("FAILED");
    expect(job.failure?.code).toBe("SITE_DOWN");
    expect(w.outbound.last()).toMatchObject({ kind: "STOP" });
    expect(await w.store.getLockHolder()).toBe(jobId);
  });

  it("abort: stop message to Instinct, ABORTED, lock released once Instinct is quiet", async () => {
    w.llm.reply(sup("abort", { to_user: "I've stopped: the website is asking for things we shouldn't do." }));
    await w.instinctSays("The site wants me to install a browser extension, should I?");
    const job = await w.job(jobId);
    expect(job.status).toBe("ABORTED");
    expect(w.outbound.last()).toMatchObject({ kind: "STOP", text: "Please stop this job." });
    expect((await w.store.getConversation(w.conversationId))!.activeJobId).toBeNull();
    expect(await w.kinds(jobId)).toEqual(expect.arrayContaining(["STOP_SENT", "ABORT"]));
    // After a stop the lock drains (Instinct may still answer it); the sweeper frees it after a quiet minute.
    w.clock.advance(61 * SECOND);
    await w.sweep();
    expect(await w.store.getLockHolder()).toBeNull();
  });

  it("none: just logged", async () => {
    w.llm.reply(sup("none"));
    await w.instinctSays("Page loaded");
    expect((await w.job(jobId)).status).toBe("RUNNING");
    expect((await w.event(jobId, "SUPERVISOR")).meta["action"]).toBe("none");
  });
});

describe("messages to the user", () => {
  it("{{field}} in the final message is filled for the user; the job log keeps the placeholder", async () => {
    w.llm.reply(
      sup("final_to_user", {
        verified: true,
        to_user: "Done! Complaint CMP-2026-7781 is filed for consumer number {{consumer_number}}. Screenshots attached for your records.",
      }),
    );
    await w.doneWithScreenshots(jobId, DONE_JSON.replace('"notes":""', '"notes":"consumer 170012345678"'));
    expect((await w.job(jobId)).status).toBe("DONE");
    expect((await w.lastAssistant()).text).toBe(
      "Done! Complaint CMP-2026-7781 is filed for consumer number 170012345678. Screenshots attached for your records.",
    );
    expect((await w.event(jobId, "FINAL_TO_USER")).text).toContain("consumer number {{consumer_number}}");
    expect(await w.kinds(jobId)).not.toContain("LEAK_BLOCKED");
  });

  it("a final message the leak check blocks still gives the user the reference number", async () => {
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Your router complaint is filed: CMP-2026-7781." }));
    await w.doneWithScreenshots(jobId);
    const final = await w.lastAssistant();
    expect(final.text).toBe("It's done. Your reference number is CMP-2026-7781. Screenshots are attached for your records.");
    expect(final.attachments).toEqual([`jobs/${jobId}/form.png`, `jobs/${jobId}/confirmation.png`]);
    expect((await w.job(jobId)).status).toBe("DONE");
    expect(await w.kinds(jobId)).toContain("LEAK_BLOCKED");
  });

  it("a blocked final message on a failure says it couldn't finish", async () => {
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "FAILED: the JSON said ACCOUNT_LOCKED." }));
    await w.instinctSays("FAILED: ACCOUNT_LOCKED too many attempts");
    expect((await w.lastAssistant()).text).toBe("I couldn't finish this on the website. Message me when you want me to try again.");
    expect((await w.job(jobId)).failure).toEqual({ code: "ACCOUNT_LOCKED", reason: "too many attempts" });
  });

  it("a blocked final message on a job that was neither finished nor verified says it couldn't finish", async () => {
    w.llm.reply(sup("final_to_user", { verified: false, to_user: "The router page is stuck, so I stopped." }));
    await w.instinctSays("NEED_INPUT[INFO]: The page keeps reloading. What should I do?");
    expect((await w.lastAssistant()).text).toBe("I couldn't finish this on the website. Message me when you want me to try again.");
  });

  it("a blocked abort message still tells the user the job stopped", async () => {
    w.llm.reply(sup("abort", { to_user: "The router replied FAILED, so I stopped." }));
    await w.instinctSays("The site wants me to install a browser extension, should I?");
    expect((await w.job(jobId)).status).toBe("ABORTED");
    expect((await w.lastAssistant()).text).toBe("I couldn't finish this on the website. Message me when you want me to try again.");
    expect((await w.event(jobId, "ABORT")).text).toBe("I couldn't finish this on the website. Message me when you want me to try again.");
    expect(await w.kinds(jobId)).toContain("LEAK_BLOCKED");
  });

  it("a question shows the user's own values; vault-only placeholders are dropped; the log keeps placeholders", async () => {
    w.llm.reply(sup("ask_user", { to_user: "I'll use the Aadhaar {{aadhaar}} saved with the website. Is {{mobile}} still your number?" }));
    await w.instinctSays("NEED_INPUT[INFO]: confirm the registered mobile");
    expect((await w.lastAssistant()).text).toBe("I'll use the Aadhaar saved with the website. Is 9876543210 still your number?");
    expect((await w.event(jobId, "ASK_USER")).text).toBe("I'll use the Aadhaar saved with the website. Is {{mobile}} still your number?");
    expect((await w.job(jobId)).pending?.promptToUser).toBe("I'll use the Aadhaar saved with the website. Is {{mobile}} still your number?");
  });
});

describe("decisions made while the job changed", () => {
  it("a decision made while the job ended meanwhile is logged stale and not applied", async () => {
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

  it("a reply to an unrelated Instinct message keeps the user's question open; their answer reaches the supervisor", async () => {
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

describe("an answer and a newer question", () => {
  it("a reply acting on the user's earlier answer doesn't close a question asked since", async () => {
    w.llm.reply(sup("ask_user", { to_user: "Which office, North or South?" }));
    await w.instinctSays("NEED_INPUT[CHOICE]: Select office: 1) North 2) South");

    // While the answer is being handled, Instinct asks something else and the user is asked about that too.
    const put = w.store.putEvent.bind(w.store);
    let interleaved = false;
    w.store.putEvent = async (e: JobEventRecord) => {
      if (!interleaved && e.kind === "USER_ANSWER") {
        interleaved = true;
        await w.instinctSays("NEED_INPUT[CHOICE]: Also, which category? billing / meter");
      }
      await put(e);
    };
    w.llm.reply(
      sup("ask_user", { to_user: "And which category: billing or meter?" }),
      sup("reply_to_agent", { to_agent: "Choose South." }),
    );
    await w.userSays("South");
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "Choose South." });
    let job = await w.job(jobId);
    expect(job.status).toBe("WAITING_USER");
    expect(job.pending).toMatchObject({ type: "ROUTER_QUESTION", promptToUser: "And which category: billing or meter?" });

    w.llm.reply(sup("reply_to_agent", { to_agent: "Choose billing." }));
    await w.userSays("billing");
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "Choose billing." });
    job = await w.job(jobId);
    expect(job.status).toBe("RUNNING");
    expect(job.pending).toBeNull();
  });
});

describe("leak check and failures", () => {
  it("a leaking supervisor message is replaced by leak_fallback and logged LEAK_BLOCKED", async () => {
    w.llm.reply(sup("ask_user", { to_user: "Instinct says NEED_INPUT about {{mobile}}" }));
    await w.instinctSays("NEED_INPUT[INFO]: which mobile?");
    expect((await w.lastAssistant()).text).toBe("Give me a moment, checking something...");
    const ev = await w.event(jobId, "LEAK_BLOCKED");
    expect(ev.from).toBe("system");
    expect(ev.meta["original"]).toBe("Instinct says NEED_INPUT about {{mobile}}");
    // {{mobile}} is filled before the check (the user may see their own number), so no brace match.
    expect(ev.meta["matches"]).toEqual(expect.arrayContaining(["NEED_INPUT", "Instinct"]));
    expect((await w.event(jobId, "ASK_USER")).text).toBe("Give me a moment, checking something...");
    expect((await w.job(jobId)).pending?.promptToUser).toBe("Give me a moment, checking something...");
  });

  it("supervisor LLM failure on DONE leaves the job VERIFYING and logs ERROR", async () => {
    await w.instinctSays("", "jobs/J1/a.png");
    w.llm.reply(new LlmError("Gemini HTTP 500", { provider: "gemini", status: 500 }));
    await w.instinctSays('DONE: {"result":"ok","reference_id":"R1","screenshots":["confirmation"]}');
    expect((await w.job(jobId)).status).toBe("VERIFYING");
    expect((await w.event(jobId, "ERROR")).meta).toMatchObject({ where: "supervisor" });
  });

  it("supervisor LLM failure on other events leaves the job as it is", async () => {
    w.llm.reply("garbage", "still garbage");
    await w.instinctSays("NEED_INPUT[INFO]: which district?");
    expect((await w.job(jobId)).status).toBe("RUNNING");
    expect((await w.event(jobId, "ERROR")).meta["message"]).toContain("LlmJsonError");
  });
});
