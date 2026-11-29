// Review fixes for the inbound Lambda: which job a late Instinct message belongs
// to, what is stored when there is none, screenshot counting, captcha prompts,
// SQS redelivery, and requests Instinct sends under the wrong label.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DONE_JSON, MINUTE, SECOND, World, readyPlan, sup } from "./harness.js";

const PAYMENT = "PAYMENT_READY: Pay Rs 100 at https://pay.example.gov.in/p/1 Reference: APP99001";
const CAPTCHA_PROMPT = "The website wants you to type the text in this image. What does it say?";

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(async () => {
  await w.assertPrivacy();
});

describe("late messages and the next user's job (conc-1, e2e-4, e2e-5, sec-2, spec-3, spec-16)", () => {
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
    await w.instinctSays(PAYMENT); // A ends without a stop: B starts at once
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
    await w.instinctSays(PAYMENT);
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

describe("nothing unmasked under UNASSIGNED (spec-15, e2e-2, conc-14, sec-3)", () => {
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

describe("screenshot counting after DONE (conc-2, spec-14)", () => {
  it("an earlier captcha screenshot doesn't count towards DONE: verification waits for the DONE's own images", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("NEED_INPUT[CAPTCHA]: can't read it", `jobs/${jobId}/captcha.png`);
    await w.userSays("x7Kp2");
    await w.instinctSays(`DONE: ${DONE_JSON}`); // promises form + confirmation
    let job = await w.job(jobId);
    expect(job.status).toBe("VERIFYING");
    expect(job.screenshotsAtDone).toBe(1);

    await w.instinctSays("", `jobs/${jobId}/form.png`);
    expect(w.llm.requests).toHaveLength(1); // the plan only: 1 of 2 images
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Filed. Complaint number CMP-2026-7781." }));
    await w.instinctSays("", `jobs/${jobId}/confirmation.png`);
    job = await w.job(jobId);
    expect(job.status).toBe("DONE");
  });

  it("images sent just before DONE (the simulator's order) still count, so DONE is verified at once", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("STATUS: submitting the form");
    await w.instinctSays("", `jobs/${jobId}/form.png`);
    await w.instinctSays("", `jobs/${jobId}/confirmation.png`);
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Filed. Complaint number CMP-2026-7781." }));
    await w.instinctSays(`DONE: ${DONE_JSON}`);
    const job = await w.job(jobId);
    expect(job.screenshotsAtDone).toBe(0);
    expect(job.status).toBe("DONE");
  });

  it("an image with a STATUS caption, then DONE in a later message, counts as sent with the DONE only if nothing came between", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("", `jobs/${jobId}/page.png`);
    await w.instinctSays("STATUS: searching for the complaint");
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Your complaint is in progress." }));
    await w.instinctSays('STATUS: found it\nDONE: {"result":"in progress","reference_id":"C-9","screenshots":["result"]}', `jobs/${jobId}/result.png`);
    const job = await w.job(jobId);
    expect(job.screenshotsAtDone).toBe(1); // page.png came before an earlier STATUS
    expect(job.status).toBe("DONE");
  });

  it("a lookup is verified on its result image even when DONE copied the two-screenshot example", async () => {
    w.llm.reply(readyPlan({ task_type: "STATUS_CHECK", goal: "Check the status of a complaint" }));
    await w.userSays("What's the status of my complaint?");
    const jobId = (await w.store.getConversation(w.conversationId))!.activeJobId!;
    await w.instinctSays(`DONE: ${DONE_JSON}`);
    expect((await w.job(jobId)).status).toBe("VERIFYING");
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Your complaint is in progress." }));
    await w.instinctSays("", `jobs/${jobId}/result.png`);
    expect((await w.job(jobId)).status).toBe("DONE");
  });
});

describe("captcha prompts (spec-5, conc-7, conc-13)", () => {
  it("a captcha question with no image is shown by the sweeper after 45 s; an image that comes later is shown again", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("NEED_INPUT[CAPTCHA]: I cannot read the captcha");
    const shown = (await w.assistantTexts()).length;
    const askedAt = (await w.job(jobId)).pending!.askedAt;
    w.clock.advance(30 * SECOND);
    await w.sweep();
    expect(await w.assistantTexts()).toHaveLength(shown);

    w.clock.advance(16 * SECOND);
    await w.sweep();
    let msg = await w.lastAssistant();
    expect(msg.text).toBe(CAPTCHA_PROMPT);
    expect(msg.attachments).toEqual([]);
    let job = await w.job(jobId);
    expect(job.pending?.needsImage).toBeUndefined();
    expect(job.pending!.askedAt > askedAt).toBe(true);
    expect((await w.event(jobId, "PROMPTED")).meta).toMatchObject({ type: "CAPTCHA" });

    await w.instinctSays("", `jobs/${jobId}/captcha.png`);
    msg = await w.lastAssistant();
    expect(msg.text).toBe(CAPTCHA_PROMPT);
    expect(msg.attachments).toEqual([`jobs/${jobId}/captcha.png`]);

    // The user's 15 minutes run from the prompt they got, not from Instinct's question.
    w.clock.advance(14 * MINUTE + 30 * SECOND);
    await w.sweep();
    job = await w.job(jobId);
    expect(job.status).toBe("WAITING_USER");
  });

  it("a second captcha question doesn't reuse the image the user already answered", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("NEED_INPUT[CAPTCHA]: please read this");
    await w.instinctSays("", `jobs/${jobId}/captcha1.png`);
    expect((await w.lastAssistant()).attachments).toEqual([`jobs/${jobId}/captcha1.png`]);
    await w.userSays("abcd1");
    expect(w.outbound.last()).toMatchObject({ kind: "CAPTCHA" });

    w.clock.advance(30 * SECOND);
    await w.instinctSays("NEED_INPUT[CAPTCHA]: that was wrong, here is a new one");
    expect((await w.job(jobId)).pending).toMatchObject({ type: "CAPTCHA", needsImage: true });
    const shown = (await w.assistantTexts()).length;
    await w.instinctSays("", `jobs/${jobId}/captcha2.png`);
    expect(await w.assistantTexts()).toHaveLength(shown + 1);
    expect((await w.lastAssistant()).attachments).toEqual([`jobs/${jobId}/captcha2.png`]);
  });

  it("a fresh captcha sent with its question while the last prompt is open is shown once, with the new image", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("NEED_INPUT[CAPTCHA]: read this", `jobs/${jobId}/c1.png`);
    const shown = (await w.assistantTexts()).length;
    await w.instinctSays("NEED_INPUT[CAPTCHA]: it refreshed, read this one", `jobs/${jobId}/c2.png`);
    expect(await w.assistantTexts()).toHaveLength(shown + 1);
    expect((await w.lastAssistant()).attachments).toEqual([`jobs/${jobId}/c2.png`]);
    expect((await w.job(jobId)).pending?.needsImage).toBeUndefined();
  });
});

describe("SQS redelivery (conc-10)", () => {
  it("the same WhatsApp message delivered twice is handled once", async () => {
    const jobId = await w.startJob();
    w.llm.reply(sup("reply_to_agent", { to_agent: "Choose the first option." }));
    await w.instinctSays("STATUS: logging in\nNEED_INPUT[CHOICE]: Which category? 1) Billing 2) Meter", `jobs/${jobId}/menu.png`);
    const texts = await w.assistantTexts();
    const kinds = await w.kinds(jobId);
    const sent = w.outbound.sent.length;

    await w.redeliver();
    expect(await w.assistantTexts()).toEqual(texts);
    expect(await w.kinds(jobId)).toEqual(kinds);
    expect(w.outbound.sent).toHaveLength(sent);
    expect(w.llm.requests).toHaveLength(2);
    expect((await w.job(jobId)).screenshots).toEqual([`jobs/${jobId}/menu.png`]);
  });

  it("a redelivered OTP request is not shown twice", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    const texts = await w.assistantTexts();
    await w.redeliver();
    expect(await w.assistantTexts()).toEqual(texts);
    expect((await w.kinds(jobId)).filter((k) => k === "NEED_INPUT")).toHaveLength(1);
  });
});

describe("codes asked for under another label (sec-7)", () => {
  it("an OTP request sent as NEED_INPUT[INFO] takes the OTP path, never the LLM", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("NEED_INPUT[INFO]: Please provide the OTP sent to the registered mobile XXXXXX3210");
    expect(w.llm.requests).toHaveLength(1);
    expect((await w.job(jobId)).pending?.type).toBe("OTP");
    expect((await w.lastAssistant()).text).toBe(
      "The website just sent an OTP to your number ending 3210. Can you share it? It expires in a few minutes.",
    );
    expect((await w.event(jobId, "NEED_INPUT")).meta).toMatchObject({ needType: "INFO", handledAs: "OTP" });

    w.secrets.push("482913");
    await w.userSays("482913");
    expect(w.outbound.last()).toMatchObject({ kind: "OTP", text: "OTP: 482913" });
    expect((await w.event(jobId, "USER_REPLY")).text).toBe("OTP: [hidden]");
  });

  it("an untagged OTP request takes the OTP path", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("Please share the OTP you received on XXXXXX3210");
    expect(w.llm.requests).toHaveLength(1);
    expect((await w.job(jobId)).pending?.type).toBe("OTP");
    expect((await w.event(jobId, "UNTAGGED")).meta).toMatchObject({ handledAs: "OTP" });
  });

  it("a HELP asking for the captcha takes the captcha path and is not counted as a HELP", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("NEED_INPUT[HELP]: I can't read the captcha, what does it say?", `jobs/${jobId}/cap.png`);
    expect(w.llm.requests).toHaveLength(1);
    const job = await w.job(jobId);
    expect(job.pending?.type).toBe("CAPTCHA");
    expect(job.counters.helpCount).toBe(0);
    expect((await w.lastAssistant()).attachments).toEqual([`jobs/${jobId}/cap.png`]);
  });
});

describe("HELP limit (spec-11)", () => {
  it("the third HELP counts as the one retry, so the supervisor sees the FAILED it asks for as already retried", async () => {
    const jobId = await w.startJob();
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
});

describe("consent prompt (spec-12)", () => {
  it("website wording such as 'router' or braces doesn't turn the consent question into 'checking something'", async () => {
    const jobId = await w.startJob();
    w.codeOnly.push("Wi-Fi router");
    await w.instinctSays("NEED_INPUT[CONSENT]: I agree the Wi-Fi router {model X} stays the property of BSNL");
    expect((await w.lastAssistant()).text).toBe(
      'Before submitting, the website asks you to agree to this: "I agree the Wi-Fi router (model X) stays the property of BSNL". Okay to go ahead?',
    );
    expect(await w.kinds(jobId)).not.toContain("LEAK_BLOCKED");
    expect((await w.job(jobId)).pending?.type).toBe("CONSENT");
  });
});

describe("numbers DynamoDB can't store (aws-2)", () => {
  /** True if v holds a number the DynamoDB marshaller rejects (unsafe integer, Infinity, NaN). */
  const unstorable = (v: unknown): boolean =>
    typeof v === "number"
      ? !Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))
      : v !== null && typeof v === "object" && Object.values(v).some(unstorable);

  it("big or non-finite numbers in DONE reach the job result and the log as strings", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("", `jobs/${jobId}/confirmation.png`);
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Filed. Application number 20261129000123456789." }));
    await w.instinctSays(
      'DONE: {"result":"Complaint registered","reference_id":20261129000123456789,"ids":[20261129000123456789],"fee":1e400,"screenshots":["confirmation"]}',
    );
    const job = await w.job(jobId);
    expect(job.status).toBe("DONE");
    expect(job.result).toMatchObject({ reference_id: "20261129000123456789", fee: "Infinity" });
    expect(unstorable(job.result)).toBe(false);
    expect(unstorable((await w.event(jobId, "DONE")).meta)).toBe(false);
  });
});
