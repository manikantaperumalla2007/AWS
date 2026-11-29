import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MINUTE, SECOND, World, sup } from "./harness.js";

const CAPTCHA_PROMPT = "The website wants you to type the text in this image. What does it say?";

let w: World;
let jobId: string;
beforeEach(async () => {
  w = await World.create();
  jobId = await w.startJob();
});
afterEach(async () => {
  await w.assertPrivacy();
});

describe("OTP (code-handled)", () => {
  it("asks with last4, waits, forwards the reply, hides it everywhere", async () => {
    const OTP = "482913";
    w.secrets.push(OTP);
    w.codeOnly.push("OTP sent to XXXXXX3210", "The website just sent an OTP");

    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210, please share");
    let job = await w.job(jobId);
    expect(job.status).toBe("WAITING_USER");
    expect(job.pending).toMatchObject({ type: "OTP" });
    expect(job.stagesSent).toEqual(["started", "logging_in"]);
    expect((await w.assistantTexts()).slice(-2)).toEqual([
      "Logging in to your account...",
      "The website just sent an OTP to your number ending 3210. Can you share it? It expires in a few minutes.",
    ]);
    expect(w.llm.requests).toHaveLength(1); // planning only: the OTP event never reached the supervisor

    await w.userSays(OTP);
    job = await w.job(jobId);
    expect(job.status).toBe("RUNNING");
    expect(job.pending).toBeNull();
    expect(w.outbound.last()).toMatchObject({ jobId, kind: "OTP", text: `OTP: ${OTP}` });

    const reply = await w.event(jobId, "USER_REPLY");
    expect(reply).toMatchObject({ from: "user", text: "OTP: [hidden]" });
    expect(reply.meta["sensitive"]).toBe(true);
    expect((await w.event(jobId, "FORWARDED")).meta).toMatchObject({ type: "OTP" });

    // A later supervisor call sees neither the OTP prompt nor the code.
    w.llm.reply(sup("none", { reason: "just an update" }));
    await w.instinctSays("Logged in successfully, opening the complaint form now");
    const input = w.llm.input(-1);
    expect(JSON.stringify(input["chat_last_10"])).toContain("[handled by code, not shown]");
  });

  it("without a masked number the OTP message drops 'ending'", async () => {
    await w.instinctSays("NEED_INPUT[OTP]: please send the OTP");
    expect((await w.lastAssistant()).text).toBe(
      "The website just sent an OTP to your number. Can you share it? It expires in a few minutes.",
    );
  });

  it("a send failure reopens the prompt so the user can resend", async () => {
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent");
    w.outbound.failNext = true;
    w.secrets.push("111222");
    await w.userSays("111222");
    const job = await w.job(jobId);
    expect(job.status).toBe("WAITING_USER");
    expect(job.pending?.type).toBe("OTP");
    expect((await w.lastAssistant()).text).toBe("Sorry, something went wrong on my side. Please try again in a minute.");
  });
});

describe("CAPTCHA (code-handled)", () => {
  it("with a recent screenshot: asks right away with the image attached", async () => {
    const ANSWER = "x7Kp2";
    w.secrets.push(ANSWER);
    await w.instinctSays("", "jobs/J1/captcha.png");
    await w.instinctSays("NEED_INPUT[CAPTCHA]: can't read this captcha");
    const msg = await w.lastAssistant();
    expect(msg.text).toBe(CAPTCHA_PROMPT);
    expect(msg.attachments).toEqual(["jobs/J1/captcha.png"]);
    expect((await w.job(jobId)).pending).toMatchObject({ type: "CAPTCHA" });
    expect((await w.job(jobId)).pending?.needsImage).toBeUndefined();

    await w.userSays(ANSWER);
    expect(w.outbound.last()).toMatchObject({ kind: "CAPTCHA", text: `Captcha text: ${ANSWER}` });
    expect((await w.event(jobId, "USER_REPLY")).text).toBe("Captcha text: [hidden]");
    expect((await w.job(jobId)).status).toBe("RUNNING");

    // The captcha prompt and answer stay out of later supervisor calls.
    w.codeOnly.push("type the text in this image");
    w.llm.reply(sup("none"));
    await w.instinctSays("Captcha accepted, continuing");
    expect(w.llm.requests).toHaveLength(2);
  });

  it("without an image: waits for it (needsImage), then asks with that image", async () => {
    await w.instinctSays("", "jobs/J1/old.png");
    w.clock.advance(3 * MINUTE); // too old to be this captcha
    const before = (await w.assistantTexts()).length;
    await w.instinctSays("NEED_INPUT[CAPTCHA]: captcha attached");
    let job = await w.job(jobId);
    expect(job.status).toBe("WAITING_USER");
    expect(job.pending).toMatchObject({ type: "CAPTCHA", needsImage: true });
    expect(await w.assistantTexts()).toHaveLength(before);

    await w.instinctSays("", "jobs/J1/captcha.png");
    job = await w.job(jobId);
    expect(job.pending?.needsImage).toBeUndefined();
    const msg = await w.lastAssistant();
    expect(msg.text).toBe(CAPTCHA_PROMPT);
    expect(msg.attachments).toEqual(["jobs/J1/captcha.png"]);
    expect(job.screenshots).toEqual(["jobs/J1/old.png", "jobs/J1/captcha.png"]);
  });

  it("image and captcha request in one message (caption)", async () => {
    await w.instinctSays("NEED_INPUT[CAPTCHA]: please read this", "jobs/J1/cap.png");
    expect((await w.lastAssistant()).attachments).toEqual(["jobs/J1/cap.png"]);
    expect((await w.job(jobId)).pending?.needsImage).toBeUndefined();
  });

  it("a user message is not taken as the captcha answer while its picture hasn't been shown; the prompt shows when the image arrives", async () => {
    await w.instinctSays("NEED_INPUT[CAPTCHA]: I couldn't read the captcha. Screenshot attached.");
    expect((await w.job(jobId)).pending).toMatchObject({ type: "CAPTCHA", needsImage: true });
    const sent = w.outbound.sent.length;

    await w.userSays("any update?");
    expect(w.outbound.sent).toHaveLength(sent);
    expect((await w.lastAssistant()).text).toBe("Still working on it, I'll update you shortly.");
    expect((await w.job(jobId)).pending).toMatchObject({ type: "CAPTCHA", needsImage: true });

    await w.instinctSays("", "jobs/J1/captcha.png");
    expect((await w.lastAssistant()).text).toBe(CAPTCHA_PROMPT);
    w.secrets.push("x7Kp2");
    await w.userSays("x7Kp2");
    expect(w.outbound.last()).toMatchObject({ kind: "CAPTCHA", text: "Captcha text: x7Kp2" });
  });

  it("a captcha question with no image is shown by the sweeper after 45 s; an image that comes later is shown again", async () => {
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
    await w.instinctSays("NEED_INPUT[CAPTCHA]: read this", `jobs/${jobId}/c1.png`);
    const shown = (await w.assistantTexts()).length;
    await w.instinctSays("NEED_INPUT[CAPTCHA]: it refreshed, read this one", `jobs/${jobId}/c2.png`);
    expect(await w.assistantTexts()).toHaveLength(shown + 1);
    expect((await w.lastAssistant()).attachments).toEqual([`jobs/${jobId}/c2.png`]);
    expect((await w.job(jobId)).pending?.needsImage).toBeUndefined();
  });
});

describe("CONSENT (code-handled)", () => {
  const CONSENT = "I confirm the details are correct and agree to the terms of service";

  it("quotes the text; agreement continues", async () => {
    w.codeOnly.push(CONSENT);
    await w.instinctSays(`NEED_INPUT[CONSENT]: ${CONSENT}`);
    expect((await w.lastAssistant()).text).toBe(
      `Before submitting, the website asks you to agree to this: "${CONSENT}". Okay to go ahead?`,
    );
    expect((await w.job(jobId)).pending?.type).toBe("CONSENT");

    await w.userSays("haan theek hai");
    expect(w.outbound.last()).toMatchObject({ kind: "CONSENT", text: "The user agrees. Continue." });
    const reply = await w.event(jobId, "USER_REPLY");
    expect(reply.text).toBe("haan theek hai");
    expect(reply.meta).toMatchObject({ agreed: true, sensitive: true });
    expect((await w.job(jobId)).status).toBe("RUNNING");

    // Later supervisor input has the consent events blanked.
    w.llm.reply(sup("none"));
    await w.instinctSays("Submitted the form, waiting for the receipt");
    expect(w.llm.allText()).not.toContain("The user agrees. Continue.");
  });

  it("a refusal tells Instinct to stop with USER_DECLINED", async () => {
    await w.instinctSays(`NEED_INPUT[CONSENT]: ${CONSENT}`);
    await w.userSays("no, not ok");
    expect(w.outbound.last()).toMatchObject({
      kind: "CONSENT",
      text: "The user does not agree. Stop and reply FAILED: USER_DECLINED.",
    });
    expect((await w.event(jobId, "FORWARDED")).meta).toMatchObject({ type: "CONSENT", agreed: false });
  });

  it("an ID number typed along with the consent answer is hidden in the job log", async () => {
    w.secrets.push("2345 6789 0123");
    await w.instinctSays(`NEED_INPUT[CONSENT]: ${CONSENT}`);
    await w.userSays("yes ok, my aadhaar is 2345 6789 0123 and mobile 9876543210");
    expect(w.outbound.last()).toMatchObject({ kind: "CONSENT", text: "The user agrees. Continue." });
    expect((await w.event(jobId, "USER_REPLY")).text).toBe("yes ok, my aadhaar is [ID hidden] and mobile {{mobile}}");
  });

  it("long consent text is truncated to 500 characters in the quote", async () => {
    await w.instinctSays(`NEED_INPUT[CONSENT]: ${"a".repeat(800)}`);
    const text = (await w.lastAssistant()).text;
    expect(text).toContain(`"${"a".repeat(499)}…"`);
    expect(text).not.toContain("a".repeat(500));
  });

  it("website wording such as 'router' or braces doesn't turn the consent question into 'checking something'", async () => {
    w.codeOnly.push("Wi-Fi router");
    await w.instinctSays("NEED_INPUT[CONSENT]: I agree the Wi-Fi router {model X} stays the property of BSNL");
    expect((await w.lastAssistant()).text).toBe(
      'Before submitting, the website asks you to agree to this: "I agree the Wi-Fi router (model X) stays the property of BSNL". Okay to go ahead?',
    );
    expect(await w.kinds(jobId)).not.toContain("LEAK_BLOCKED");
    expect((await w.job(jobId)).pending?.type).toBe("CONSENT");
  });
});

describe("PAYMENT (code-handled)", () => {
  it("PAYMENT_READY hands off to the user: DONE, paymentHandoff, lock released", async () => {
    const PAY = "PAYMENT_READY: Fee of Rs 250 due at https://pay.example.gov.in/x?id=9 Reference: APP12345";
    w.codeOnly.push("pay.example.gov.in");
    await w.instinctSays("", "jobs/J1/summary.png");
    await w.instinctSays(PAY);

    const job = await w.job(jobId);
    expect(job.status).toBe("DONE");
    expect(job.result).toMatchObject({ paymentHandoff: true, amount: "250", link: "https://pay.example.gov.in/x?id=9", ref: "APP12345" });
    expect(job.pending).toBeNull();
    expect(await w.store.getLockHolder()).toBeNull();

    const conv = await w.store.getConversation(w.conversationId);
    expect(conv!.activeJobId).toBeNull();
    const msg = await w.lastAssistant();
    expect(msg.text).toBe(
      "Everything's filled in. The last step is paying Rs 250; you can do that here: https://pay.example.gov.in/x?id=9. Reference: APP12345.",
    );
    expect(msg.attachments).toEqual(["jobs/J1/summary.png"]);
    expect(conv!.contextStartSk).toBe(msg.sk);
    expect(await w.kinds(jobId)).toEqual(expect.arrayContaining(["PAYMENT_HANDOFF", "LOCK_RELEASED"]));
    expect(w.llm.requests).toHaveLength(1);
  });

  it("NEED_INPUT[PAYMENT] without amount and link uses payment_no_details with the reference", async () => {
    await w.instinctSays("NEED_INPUT[PAYMENT]: payment page reached, application no: APP777001");
    expect((await w.job(jobId)).status).toBe("DONE");
    expect((await w.lastAssistant()).text).toBe(
      "Everything's filled in. The last step is the payment, which you'll need to do on the website yourself. Reference: APP777001.",
    );
  });

  it("a payment link the leak check blocks still hands the payment over, without the link", async () => {
    await w.instinctSays("PAYMENT_READY: Pay Rs 100 at https://pay.example.gov.in/router/pay?id=1 Reference: APP99001");
    expect((await w.lastAssistant()).text).toBe(
      "Everything's filled in. The last step is the payment, which you'll need to do on the website yourself.",
    );
    const job = await w.job(jobId);
    expect(job.status).toBe("DONE");
    expect(job.result).toMatchObject({ paymentHandoff: true, link: "https://pay.example.gov.in/router/pay?id=1" });
    expect((await w.event(jobId, "LEAK_BLOCKED")).meta["matches"]).toEqual(["router"]);
  });

  it("amount and link without a reference drop the Reference sentence", async () => {
    await w.instinctSays("PAYMENT_READY: pay Rs 50 here https://pay.example.gov.in/q");
    expect((await w.lastAssistant()).text).toBe(
      "Everything's filled in. The last step is paying Rs 50; you can do that here: https://pay.example.gov.in/q.",
    );
  });
});

describe("router questions", () => {
  it("ask_user sets ROUTER_QUESTION; the answer runs the supervisor with USER_ANSWER as latest event", async () => {
    w.llm.reply(sup("ask_user", { to_user: "The website has two offices listed, North or South. Which is yours?" }));
    await w.instinctSays("NEED_INPUT[CHOICE]: Select office: 1) North 2) South");
    let job = await w.job(jobId);
    expect(job.status).toBe("WAITING_USER");
    expect(job.pending).toMatchObject({
      type: "ROUTER_QUESTION",
      promptToUser: "The website has two offices listed, North or South. Which is yours?",
    });
    expect((await w.event(jobId, "ASK_USER")).from).toBe("router");

    w.llm.reply(sup("reply_to_agent", { to_agent: "Choose South." }));
    await w.userSays("South one");
    const input = w.llm.input(-1);
    expect(input["latest_event"]).toMatchObject({ from: "user", kind: "USER_ANSWER", text: "South one" });
    job = await w.job(jobId);
    expect(job.status).toBe("RUNNING");
    expect(job.pending).toBeNull();
    expect(w.outbound.last()).toMatchObject({ kind: "REPLY", text: "Choose South." });
    expect(job.counters.routerExchanges).toBe(1);
  });

  it("an Instinct message while waiting on an OTP never replaces the OTP prompt", async () => {
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    const texts = (await w.assistantTexts()).length;
    w.llm.reply(sup("ask_user", { to_user: "Can you share the code you got?" }));
    await w.instinctSays("Waiting for the code");
    const job = await w.job(jobId);
    expect(job.pending?.type).toBe("OTP");
    expect(await w.assistantTexts()).toHaveLength(texts);
    expect((await w.event(jobId, "ASK_USER")).meta["notSent"]).toBe("waiting for OTP");

    w.secrets.push("654321");
    await w.userSays("654321");
    expect(w.outbound.last()).toMatchObject({ kind: "OTP", text: "OTP: 654321" });
  });
});
