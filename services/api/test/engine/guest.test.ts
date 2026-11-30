// Public guest mode in the engine (docs/GUEST-MODE.md): guests get lookup-only
// jobs within a daily job quota, and a guest job that reaches a login, consent,
// payment or submit step is stopped. Owners are unaffected.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GUEST_LIMITS, renderExtraTemplate } from "@govagent/shared";
import { handleUserMessage } from "../../src/engine/index.js";
import { QUOTA_JOB_ID } from "../../src/lib/ports.js";
import { World, readyPlan } from "./harness.js";

const IP = "203.0.113.7";
const LOOKUP_ONLY = renderExtraTemplate("guest_lookup_only", "en");
const LIMIT = renderExtraTemplate("guest_limit", "en");
const DAY = "2026-11-29"; // the harness clock's day

const lookupPlan = (overrides: Record<string, unknown> = {}) =>
  readyPlan({
    task_type: "INFO",
    goal: "Find the electricity complaints helpline number",
    flow: ["NAVIGATE", "SEARCH", "RETRIEVE"],
    fields_needed: [],
    free_text: {},
    expected_output: "helpline number",
    ...overrides,
  });

let w: World;
beforeEach(async () => {
  w = await World.create();
  // The api Lambda stores guests' records with guest: true.
  w.store.users.get(w.userId)!.guest = true;
  w.store.conversations.get(w.conversationId)!.guest = true;
});
afterEach(async () => {
  await w.assertPrivacy();
});

/** A guest message as the api Lambda hands it on: with the caller's IP. */
async function guestSays(text: string, guestIp: string | null = IP): Promise<void> {
  const messageSk = await w.saveUserMessage(text);
  await handleUserMessage(w.deps, { conversationId: w.conversationId, messageSk, ...(guestIp ? { guestIp } : {}) });
}

async function activeJobId(): Promise<string | null> {
  return (await w.store.getConversation(w.conversationId))!.activeJobId;
}

async function fillQuota(key: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) await w.store.consumeQuota(key, n, `${DAY}T00:00:00.000Z`);
}

describe("planning for guests", () => {
  it("a lookup becomes a guest job sent to Instinct", async () => {
    w.llm.reply(lookupPlan());
    await guestSays("What is the electricity complaints helpline number in Pune?");
    const jobId = await activeJobId();
    expect(jobId).not.toBeNull();
    const job = await w.job(jobId!);
    expect(job.guest).toBe(true);
    expect(job.status).toBe("SENT");
    expect(w.outbound.last()).toMatchObject({ jobId, kind: "TASK" });
  });

  it("a status check without a login is a lookup too", async () => {
    w.llm.reply(lookupPlan({ task_type: "STATUS_CHECK", flow: ["NAVIGATE", "FILL", "RETRIEVE"] }));
    await guestSays("Check the status of application 123");
    expect((await w.job((await activeJobId())!)).guest).toBe(true);
  });

  it.each(["LOGIN_PASSWORD", "LOGIN_OTP", "SUBMIT", "UPLOAD", "PAY_HANDOFF"])(
    "a plan with %s gets guest_lookup_only and no job",
    async (step) => {
      w.llm.reply(lookupPlan({ flow: ["NAVIGATE", step, "RETRIEVE"] }));
      await guestSays("Please do it");
      expect(await w.assistantTexts()).toEqual([LOOKUP_ONLY]);
      expect(w.store.jobs.size).toBe(0);
      expect(w.outbound.sent).toEqual([]);
      expect(await activeJobId()).toBeNull();
    },
  );

  it.each(["COMPLAINT", "APPLICATION", "UPDATE_DETAILS"])("a %s plan gets guest_lookup_only, even with a lookup flow", async (taskType) => {
    w.llm.reply(lookupPlan({ task_type: taskType }));
    await guestSays("My electricity bill is wrong, please file a complaint");
    expect(await w.assistantTexts()).toEqual([LOOKUP_ONLY]);
    expect(w.store.jobs.size).toBe(0);
    expect(w.outbound.sent).toEqual([]);
    // Refused before details are asked for or pulled from the chat (no extractor call).
    expect(w.llm.requests).toHaveLength(1);
  });

  it("replies in the user's language", async () => {
    w.llm.reply(lookupPlan({ task_type: "COMPLAINT", language: "hinglish" }));
    await guestSays("mera bijli ka bill galat hai, complaint kar do");
    expect(await w.assistantTexts()).toEqual([renderExtraTemplate("guest_lookup_only", "hinglish")]);
  });

  it("clarify and out_of_scope answers work as for owners", async () => {
    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "Which city?" }));
    await guestSays("helpline number?");
    expect(await w.assistantTexts()).toEqual(["Which city?"]);
    expect(w.store.jobs.size).toBe(0);
  });

  it("a guest conversation is limited even when its user record is not marked", async () => {
    delete w.store.users.get(w.userId)!.guest;
    w.llm.reply(readyPlan());
    await guestSays("My electricity bill is wrong, please file a complaint");
    expect(await w.assistantTexts()).toEqual([LOOKUP_ONLY]);
    expect(w.store.jobs.size).toBe(0);
  });
});

describe("guest job quota", () => {
  it(`allows ${GUEST_LIMITS.jobs.perIp} jobs per IP per day, then guest_limit and no job`, async () => {
    await fillQuota(`${DAY}#ip#${IP}#jobs`, GUEST_LIMITS.jobs.perIp);
    w.llm.reply(lookupPlan());
    await guestSays("helpline number?");
    expect(await w.assistantTexts()).toEqual([LIMIT]);
    expect(w.store.jobs.size).toBe(0);
    expect(w.outbound.sent).toEqual([]);
    // Stopped by its own IP limit: nothing taken from everyone else's quota.
    expect((await w.store.listEvents(QUOTA_JOB_ID)).map((q) => q.sk)).toEqual([`${DAY}#ip#${IP}#jobs`]);
    expect(JSON.stringify(w.log.lines)).not.toContain(IP);
  });

  it("each guest job takes one per-IP and one all-guests unit", async () => {
    w.llm.reply(lookupPlan());
    await guestSays("helpline number?");
    const counters = (await w.store.listEvents(QUOTA_JOB_ID)) as unknown as Array<{ sk: string; n: number }>;
    expect(counters.map((c) => [c.sk, c.n])).toEqual([
      [`${DAY}#all#jobs`, 1],
      [`${DAY}#ip#${IP}#jobs`, 1],
    ]);
  });

  it(`stops every IP once all guests used ${GUEST_LIMITS.jobs.all} jobs`, async () => {
    await fillQuota(`${DAY}#all#jobs`, GUEST_LIMITS.jobs.all);
    w.llm.reply(lookupPlan());
    await guestSays("helpline number?");
    expect(await w.assistantTexts()).toEqual([LIMIT]);
    expect(w.store.jobs.size).toBe(0);
  });

  it("counts a message without an IP under 'unknown'", async () => {
    await fillQuota(`${DAY}#ip#unknown#jobs`, GUEST_LIMITS.jobs.perIp);
    w.llm.reply(lookupPlan());
    await guestSays("helpline number?", null);
    expect(await w.assistantTexts()).toEqual([LIMIT]);
    expect(w.store.jobs.size).toBe(0);
  });

  it("a refused (non-lookup) plan takes no quota", async () => {
    w.llm.reply(readyPlan());
    await guestSays("My electricity bill is wrong, please file a complaint");
    expect(await w.store.listEvents(QUOTA_JOB_ID)).toEqual([]);
  });
});

describe("guest jobs stop at anything beyond a lookup", () => {
  let jobId: string;
  beforeEach(async () => {
    w.llm.reply(lookupPlan());
    await guestSays("What is the electricity complaints helpline number in Pune?");
    jobId = (await activeJobId())!;
  });

  it.each([
    "NEED_INPUT[OTP]: OTP sent to XXXXXX3210, please share",
    "NEED_INPUT[CONSENT]: I agree to the terms",
    "NEED_INPUT[PAYMENT]: Pay Rs 20 at https://pay.example.gov.in/x",
    "NEED_INPUT[CONFIRM_SUBMIT]: Ready to submit the form?",
    "PAYMENT_READY: Pay Rs 20 at https://pay.example.gov.in/x Reference: APP99001",
    "NEED_INPUT[INFO]: Please share the OTP sent to the registered mobile",
    "The site needs the OTP sent to your mobile, please share it",
  ])("%s -> ABORTED GUEST_LIMIT, Instinct told to stop, user gets guest_lookup_only", async (text) => {
    await w.instinctSays(text);
    const job = await w.job(jobId);
    expect(job.status).toBe("ABORTED");
    expect(job.failure?.code).toBe("GUEST_LIMIT");
    expect(job.pending).toBeNull();
    expect(job.stopSentAt).toBe(job.endedAt);
    expect(w.outbound.last()).toMatchObject({ jobId, kind: "STOP" });
    expect((await w.lastAssistant()).text).toBe(LOOKUP_ONLY);
    // Nothing was asked of the user, and the LLM never saw it.
    expect(await w.assistantTexts()).not.toContainEqual(expect.stringMatching(/OTP|agree|Rs 20/));
    expect(w.llm.requests).toHaveLength(1);
    expect(await w.kinds(jobId)).toEqual(expect.arrayContaining(["GUEST_LIMIT", "STOP_SENT"]));
    expect(await activeJobId()).toBeNull();
  });

  it("a captcha is still asked for", async () => {
    await w.instinctSays("NEED_INPUT[CAPTCHA]: I cannot read the captcha", `jobs/${jobId}/cap.png`);
    const job = await w.job(jobId);
    expect(job.status).toBe("WAITING_USER");
    expect(job.pending?.type).toBe("CAPTCHA");
    expect(job.failure).toBeNull();
  });

  it("an ordinary status update goes on as usual", async () => {
    await w.instinctSays("STATUS: Opening the website");
    expect((await w.job(jobId)).status).toBe("RUNNING");
  });
});

describe("owners are unchanged", () => {
  beforeEach(() => {
    delete w.store.users.get(w.userId)!.guest;
    delete w.store.conversations.get(w.conversationId)!.guest;
  });

  it("an owner's complaint job carries no guest flag and takes no quota; an OTP is asked for", async () => {
    const jobId = await w.startJob();
    const job = await w.job(jobId);
    expect(job).not.toHaveProperty("guest");
    expect(await w.store.listEvents(QUOTA_JOB_ID)).toEqual([]);
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210, please share");
    expect((await w.job(jobId)).status).toBe("WAITING_USER");
  });
});
