import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXTRACT_SYSTEM_PROMPT, LlmError, PLANNING_SYSTEM_PROMPT, newSortKey, type JobRecord } from "@govagent/shared";
import { PAYMENT_READY, PROFILE, SECOND, SITE, World, readyPlan, sup } from "./harness.js";

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(async () => {
  await w.assertPrivacy();
});

describe("planning (process Lambda, no active job)", () => {
  it("golden path: a ready plan becomes a SENT job with a filled task and a started message", async () => {
    w.llm.reply(readyPlan());
    await w.userSays("My electricity bill is wrong, please file a complaint");

    const conv = await w.store.getConversation(w.conversationId);
    const jobId = conv!.activeJobId!;
    expect(jobId).toMatch(/^J[A-Z0-9]{5}$/);
    expect(conv!.language).toBe("en");

    const job = await w.job(jobId);
    expect(job.status).toBe("SENT");
    expect(job.sentAt).not.toBeNull();
    expect(job.chatStartSk).toBeNull();
    expect(await w.store.getLockHolder()).toBe(jobId);

    // Outbound TASK carries the filled profile values...
    expect(w.outbound.sent).toHaveLength(1);
    const task = w.outbound.last();
    expect(task).toMatchObject({ v: 1, jobId, kind: "TASK" });
    expect(task.text).toContain(`[JOB ${jobId}]`);
    expect(task.text).toContain("full_name: Asha Verma");
    expect(task.text).toContain("consumer_number: 170012345678");

    // ...while the job log keeps the {{field}} template.
    const sent = await w.event(jobId, "TASK_SENT");
    expect(sent.from).toBe("system");
    expect(sent.text).toContain("full_name: {{full_name}}");
    expect(sent.text).not.toContain("Asha Verma");
    expect(await w.kinds(jobId)).toEqual(["PLAN", "LOCK_ACQUIRED", "TASK_SENT", "STAGE"]);
    expect((await w.event(jobId, "PLAN")).meta).toMatchObject({ task_type: "COMPLAINT", site_id: "elec_complaint_mh", attempts: 1 });

    expect(await w.assistantTexts()).toEqual(["On it, opening the website now."]);
    expect((await w.lastAssistant()).jobId).toBe(jobId);
    expect(job.stagesSent).toEqual(["started"]);

    // The planner saw field names, never values.
    const input = w.llm.input(0);
    expect(w.llm.requests[0]!.system).toBe(PLANNING_SYSTEM_PROMPT);
    expect(input["profile_fields"]).toEqual(["address", "consumer_number", "email", "full_name", "mobile"]);
  });

  it("sends Instinct to the registry's address, never to one the planner invented", async () => {
    w.llm.reply(readyPlan({ site_id: null, start_url: "https://www.tsspdcl.com/" }));
    await w.userSays("My electricity bill is wrong, please file a complaint");
    const jobId = (await w.store.getConversation(w.conversationId))!.activeJobId!;
    expect((await w.job(jobId)).plan).toMatchObject({ site_id: null, start_url: null });
    expect(w.outbound.last()!.text).toContain("SITE: Find the official site for: State electricity distribution company");
    expect(w.outbound.last()!.text).not.toContain("tsspdcl");
  });

  it("a registry site's address comes from the registry, not the planner's copy", async () => {
    w.llm.reply(readyPlan({ start_url: "https://typo.example/complaint" }));
    await w.userSays("My electricity bill is wrong, please file a complaint");
    const jobId = (await w.store.getConversation(w.conversationId))!.activeJobId!;
    expect((await w.job(jobId)).plan.start_url).toBe(SITE.start_url);
    expect(w.outbound.last()!.text).not.toContain("typo.example");
  });

  it("clarify: asks the question, no job", async () => {
    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "Which city is the connection in?", language: "en" }));
    await w.userSays("bill galat hai");
    expect(await w.assistantTexts()).toEqual(["Which city is the connection in?"]);
    expect((await w.store.getConversation(w.conversationId))!.activeJobId).toBeNull();
    expect(w.store.jobs.size).toBe(0);
    expect(w.outbound.sent).toHaveLength(0);
  });

  it("out_of_scope: explains, no job, language saved", async () => {
    w.llm.reply({ status: "out_of_scope", message_to_user: "Main sirf sarkari websites ke kaam mein madad karta hoon.", language: "hinglish" });
    await w.userSays("ek pizza order kar do");
    expect(await w.assistantTexts()).toEqual(["Main sirf sarkari websites ke kaam mein madad karta hoon."]);
    expect((await w.store.getConversation(w.conversationId))!.language).toBe("hinglish");
    expect(w.store.jobs.size).toBe(0);
  });

  it("planning only reads chat after contextStartSk", async () => {
    const oldSk = newSortKey(w.clock.now());
    await w.store.putMessage({ conversationId: w.conversationId, sk: oldSk, role: "assistant", text: "Done, complaint filed.", attachments: [], jobId: null });
    w.store.conversations.get(w.conversationId)!.contextStartSk = oldSk;

    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "What should I do?" }));
    await w.userSays("thanks");
    expect(w.llm.conversation()).toEqual(["thanks"]);
  });

  it("missing fields: the extractor saves what the user typed and the job starts", async () => {
    const { consumer_number: _, ...rest } = PROFILE;
    w = await World.create(rest);
    w.llm.reply(readyPlan(), { values: { consumer_number: "170099988877", full_name: "Someone Else", aadhaar: "123412341234" } });
    await w.userSays("Bill is wrong. My consumer number is 170099988877");

    expect(w.llm.requests).toHaveLength(2);
    expect(w.llm.requests[1]!.system).toBe(EXTRACT_SYSTEM_PROMPT);
    expect(w.llm.input(1)["fields"]).toEqual(["consumer_number"]);

    // Only the requested, non-vault field is saved.
    const user = await w.store.getUser(w.userId);
    expect(user!.profile["consumer_number"]).toBe("170099988877");
    expect(user!.profile["full_name"]).toBe("Asha Verma");
    expect(user!.profile).not.toHaveProperty("aadhaar");

    const jobId = (await w.store.getConversation(w.conversationId))!.activeJobId!;
    expect((await w.job(jobId)).status).toBe("SENT");
    expect(w.outbound.last().text).toContain("consumer_number: 170099988877");
    expect(JSON.stringify(await w.events(jobId))).not.toContain("170099988877");
    expect(JSON.stringify(w.log.lines)).not.toContain("170099988877");
  });

  it("still missing after extraction: need_details, no job", async () => {
    const { consumer_number: _, mobile: __, ...rest } = PROFILE;
    w = await World.create(rest);
    w.llm.reply(readyPlan({ fields_needed: ["full_name", "mobile", "consumer_number", "aadhaar"] }), { values: { mobile: null, consumer_number: null } });
    await w.userSays("Bill is wrong");
    expect(await w.assistantTexts()).toEqual([
      "To do this I need a few details: mobile and consumer number. Can you send them?",
    ]);
    expect(w.store.jobs.size).toBe(0);
    expect(w.outbound.sent).toHaveLength(0);
    // Vault-only fields are never asked for.
    expect(w.llm.input(1)["fields"]).toEqual(["mobile", "consumer_number"]);
  });

  it("extractor failure counts as nothing extracted", async () => {
    const { consumer_number: _, ...rest } = PROFILE;
    w = await World.create(rest);
    w.llm.reply(readyPlan(), new LlmError("quota", { provider: "gemini", status: 429 }));
    await w.userSays("Bill is wrong");
    expect(await w.assistantTexts()).toEqual(["To do this I need a few details: consumer number. Can you send them?"]);
    expect(w.store.jobs.size).toBe(0);
  });

  it("planning LLM failure: error template, no job", async () => {
    w.llm.reply(new LlmError("Gemini HTTP 503", { provider: "gemini", status: 503 }));
    await w.userSays("My bill is wrong");
    expect(await w.assistantTexts()).toEqual(["Sorry, something went wrong on my side. Please try again in a minute."]);
    expect(w.store.jobs.size).toBe(0);
    expect(w.log.lines.some((l) => l.level === "error" && l.message === "planning failed")).toBe(true);
  });

  it("planning output invalid twice: error template", async () => {
    w.llm.reply("not json", '{"status":"ready"}');
    await w.userSays("My bill is wrong");
    expect(w.llm.requests).toHaveLength(2);
    expect(await w.assistantTexts()).toEqual(["Sorry, something went wrong on my side. Please try again in a minute."]);
  });

  it("lock busy: second job is QUEUED with a queued message, and starts when the first ends", async () => {
    const first = await w.startJob();
    const otherUser = await w.addUser({ ...PROFILE, full_name: "Ravi Kumar" });
    w.secrets.push("Ravi Kumar");
    const otherConv = await w.addConversation(otherUser);

    w.llm.reply(readyPlan());
    await w.userSays("Mera bill galat hai", otherConv);
    const second = (await w.store.getConversation(otherConv))!.activeJobId!;
    expect((await w.job(second)).status).toBe("QUEUED");
    expect(await w.kinds(second)).toEqual(["PLAN", "QUEUED"]);
    expect(await w.assistantTexts(otherConv)).toEqual([
      // The user wrote Hinglish ("Mera bill galat hai"), so the fixed reply is in Hinglish too.
      "Samajh gaya. Pehle ek aur kaam khatam kar raha hoon, phir aapka shuru karunga.",
    ]);
    expect(w.outbound.sent.map((m) => m.jobId)).toEqual([first]);

    // The first job ends (payment handoff); the queued one starts.
    await w.instinctSays(PAYMENT_READY);
    expect((await w.job(first)).status).toBe("DONE");
    expect(await w.store.getLockHolder()).toBe(second);
    expect((await w.job(second)).status).toBe("SENT");
    expect(w.outbound.last()).toMatchObject({ jobId: second, kind: "TASK" });
    expect(w.outbound.last().text).toContain("full_name: Ravi Kumar");
    expect((await w.assistantTexts(otherConv)).at(-1)).toBe("Kaam shuru, website khol rahe hain.");
  });

  it("two messages planned at once: the job that loses the conversation is ended SUPERSEDED with a holding reply", async () => {
    // Another message's job claims the conversation between this one's createJob and its claim.
    const create = w.store.createJob.bind(w.store);
    w.store.createJob = async (job: JobRecord) => {
      const created = await create(job);
      await w.store.claimConversation(w.conversationId, "JOTHER", w.clock.now().toISOString());
      return created;
    };
    w.llm.reply(readyPlan());
    await w.userSays("My electricity bill is wrong, please file a complaint");

    const job = [...w.store.jobs.values()][0]!;
    expect(job.status).toBe("ABORTED");
    expect(job.failure?.code).toBe("SUPERSEDED");
    expect(job.endedAt).toEqual(expect.any(String));
    expect(await w.assistantTexts()).toEqual(["Still working on it, I'll update you shortly."]);
    expect(w.outbound.sent).toHaveLength(0);
    expect(await w.store.getLockHolder()).toBeNull();
    expect((await w.store.getConversation(w.conversationId))!.activeJobId).toBe("JOTHER");
  });

  it("a user message while the job is RUNNING gets the holding reply", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("STATUS: opening the site");
    await w.userSays("any update?");
    expect((await w.assistantTexts()).at(-1)).toBe("Still working on it, I'll update you shortly.");
    const ev = await w.event(jobId, "USER_WHILE_RUNNING");
    expect(ev).toMatchObject({ from: "user", text: "any update?" });
    expect((await w.job(jobId)).lastUserAt).not.toBeNull();
    expect(w.llm.requests).toHaveLength(1); // no planning for it
  });

  it("an active job that already ended is released and the message is planned", async () => {
    const jobId = await w.startJob();
    // Simulate a crash after the job ended but before the conversation was released.
    w.store.jobs.get(jobId)!.status = "DONE";
    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "What else can I help with?" }));
    await w.userSays("one more thing");
    expect((await w.assistantTexts()).at(-1)).toBe("What else can I help with?");
    expect((await w.store.getConversation(w.conversationId))!.activeJobId).toBeNull();
  });

  it("planning after a finished-but-unreleased job sees only the new message, not what was typed for the old one", async () => {
    w.secrets.push("482913");
    const jobId = await w.startJob();
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    const otpSk = await w.userSays("482913");
    // endJob wrote the status, then the Lambda died before releasing the conversation.
    w.store.jobs.get(jobId)!.status = "DONE";

    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "Anything else I can help with?" }));
    await w.userSays("thanks");
    expect(w.llm.conversation()).toEqual(["thanks"]);
    const conv = await w.store.getConversation(w.conversationId);
    expect(conv!.activeJobId).toBeNull();
    expect(conv!.contextStartSk).toBe(otpSk);
    expect(w.store.jobs.size).toBe(1); // the old complaint wasn't planned again
  });

  it("task send failure ends the job FAILED SEND_FAILED and frees the lock", async () => {
    w.outbound.failNext = true;
    w.llm.reply(readyPlan());
    await w.userSays("My bill is wrong");
    const job = [...w.store.jobs.values()][0]!;
    expect(job.status).toBe("FAILED");
    expect(job.failure?.code).toBe("SEND_FAILED");
    expect(await w.store.getLockHolder()).toBeNull();
    expect((await w.store.getConversation(w.conversationId))!.activeJobId).toBeNull();
    expect((await w.assistantTexts()).at(-1)).toBe("Sorry, something went wrong on my side. Please try again in a minute.");
    expect(await w.kinds(job.jobId)).toContain("ERROR");
  });

  it("profile changed while queued: job ends FAILED MISSING_DETAILS and keeps the chat context", async () => {
    const first = await w.startJob();
    w.llm.reply(readyPlan());
    const otherConv = await w.addConversation(w.userId);
    await w.userSays("Also file one for my other connection", otherConv);
    const second = (await w.store.getConversation(otherConv))!.activeJobId!;
    await w.store.patchProfile(w.userId, {}, ["consumer_number"]);

    w.llm.reply(sup("abort", { to_user: "Okay, I've stopped." }));
    await w.instinctSays("Something odd happened on the page");
    expect((await w.job(first)).status).toBe("ABORTED");
    // After a stop the lock drains; the sweeper frees it after a quiet minute and starts the queue.
    w.clock.advance(61 * SECOND);
    await w.sweep();

    const job = await w.job(second);
    expect(job.status).toBe("FAILED");
    expect(job.failure?.code).toBe("MISSING_DETAILS");
    expect((await w.assistantTexts(otherConv)).at(-1)).toBe(
      "To do this I need a few details: consumer number. Can you send them?",
    );
    expect((await w.store.getConversation(otherConv))!.contextStartSk).toBeNull();
    expect(await w.store.getLockHolder()).toBeNull();
  });
});
