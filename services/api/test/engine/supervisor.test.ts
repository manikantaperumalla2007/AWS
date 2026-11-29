import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LlmError, SUPERVISOR_SYSTEM_PROMPT } from "@govagent/shared";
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
    expect((w.llm.input(-1)["conversation"] as Array<{ text: string }>).map((m) => m.text)).toEqual(["thanks"]);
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
