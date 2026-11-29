// Review fixes sec-1, conc-6, conc-16 (codes typed outside the OTP path),
// sec-7 (a code given as the answer to a router question), spec-5 / conc-7
// (a captcha whose picture wasn't shown yet), and codeForwardedAt.

import { afterEach, describe, expect, it } from "vitest";
import { newSortKey } from "@govagent/shared";
import { handleUserMessage } from "../../src/engine/index.js";
import { World, readyPlan, sup } from "./harness.js";

let w: World;
afterEach(async () => {
  await w.assertPrivacy();
});

/** A job whose plan has no OTP login, so only a recent OTP prompt or forward makes a message look like a code. */
async function startJobWithoutOtpLogin(world: World): Promise<string> {
  world.llm.reply(readyPlan({ flow: ["FILL", "SUBMIT", "RETRIEVE"] }));
  await world.userSays("My electricity bill is wrong, please file a complaint");
  return (await world.store.getConversation(world.conversationId))!.activeJobId!;
}

async function saveUserMessage(world: World, text: string): Promise<string> {
  const sk = newSortKey(world.clock.now());
  await world.store.putMessage({ conversationId: world.conversationId, sk, role: "user", text, attachments: [], jobId: null });
  return sk;
}

describe("codes typed outside the OTP prompt", () => {
  it("the same process event delivered twice is handled once (conc-6)", async () => {
    w = await World.create();
    w.secrets.push("482913");
    const jobId = await w.startJob();
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    const sk = await saveUserMessage(w, "482913");
    await handleUserMessage(w.deps, { conversationId: w.conversationId, messageSk: sk });
    await handleUserMessage(w.deps, { conversationId: w.conversationId, messageSk: sk });
    expect(w.outbound.sent.filter((m) => m.kind === "OTP")).toHaveLength(1);
    expect(await w.kinds(jobId)).not.toContain("USER_WHILE_RUNNING");
    expect((await w.assistantTexts()).at(-1)).not.toBe("Still working on it, I'll update you shortly.");
  });

  it("an OTP sent again or corrected after the forward is hidden from the log and the supervisor (sec-1)", async () => {
    w = await World.create();
    w.secrets.push("482913", "482931");
    const jobId = await startJobWithoutOtpLogin(w);
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    await w.userSays("482913");
    expect((await w.job(jobId)).codeForwardedAt).not.toBeNull();
    const correction = await w.userSays("sorry, 482931");
    const ev = await w.event(jobId, "USER_WHILE_RUNNING");
    expect(ev).toMatchObject({ text: "[hidden]", meta: { sensitive: true, messageSk: correction } });

    w.llm.reply(sup("none"));
    await w.instinctSays("Logged in, opening the form");
    expect(JSON.stringify(w.llm.input(-1)["chat_last_10"])).toContain("[handled by code, not shown]");
  });

  it("a code that loses the race to a later message is hidden, not logged in clear (conc-16)", async () => {
    w = await World.create();
    w.secrets.push("482913");
    const jobId = await startJobWithoutOtpLogin(w);
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    const code = await saveUserMessage(w, "482913");
    const chatter = await saveUserMessage(w, "sent it");
    await handleUserMessage(w.deps, { conversationId: w.conversationId, messageSk: chatter }); // wins the claim
    await handleUserMessage(w.deps, { conversationId: w.conversationId, messageSk: code });
    expect(await w.event(jobId, "USER_WHILE_RUNNING")).toMatchObject({ text: "[hidden]", meta: { sensitive: true, messageSk: code } });
  });

  it("a code typed before the OTP prompt arrived (SMS first) is hidden in a job that logs in with an OTP", async () => {
    w = await World.create();
    w.secrets.push("775511");
    const jobId = await w.startJob();
    await w.instinctSays("STATUS: clicked send OTP");
    await w.userSays("775511");
    expect((await w.event(jobId, "USER_WHILE_RUNNING")).text).toBe("[hidden]");
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    await w.userSays("775511");
    w.llm.reply(sup("none"));
    await w.instinctSays("Logged in, opening the form");
    expect(w.outbound.last()).toMatchObject({ kind: "OTP", text: "OTP: 775511" });
  });

  it("without an OTP login step, a code typed before the prompt is still kept from the supervisor", async () => {
    w = await World.create();
    await startJobWithoutOtpLogin(w);
    await w.instinctSays("STATUS: clicked send OTP");
    await w.userSays("775511");
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    await w.userSays("775511");
    w.llm.reply(sup("none"));
    await w.instinctSays("Logged in, opening the form");
    expect(w.llm.allText()).not.toContain("775511");
  });
});

describe("a router question that was really asking for a code (sec-7 backstop)", () => {
  it("a code given as the answer goes to Instinct as an OTP, never to the LLM", async () => {
    w = await World.create();
    w.secrets.push("482913");
    const jobId = await w.startJob();
    w.llm.reply(sup("ask_user", { to_user: "The website sent a verification code to your phone. Can you share it?" }));
    await w.instinctSays("NEED_INPUT[INFO]: Please enter the code sent to the registered mobile");
    expect((await w.job(jobId)).pending?.type).toBe("ROUTER_QUESTION");
    const calls = w.llm.requests.length;

    await w.userSays("482913");
    expect(w.llm.requests).toHaveLength(calls);
    expect(w.outbound.last()).toMatchObject({ jobId, kind: "OTP", text: "OTP: 482913" });
    expect(await w.event(jobId, "USER_ANSWER")).toMatchObject({ text: "OTP: [hidden]", meta: { sensitive: true } });
    expect((await w.event(jobId, "FORWARDED")).meta).toMatchObject({ type: "OTP", sensitive: true });
    const job = await w.job(jobId);
    expect(job.status).toBe("RUNNING");
    expect(job.codeForwardedAt).not.toBeNull();
  });

  it("an answer that isn't a code still goes to the supervisor", async () => {
    w = await World.create();
    await w.startJob();
    w.llm.reply(sup("ask_user", { to_user: "The website sent a verification code to your phone. Can you share it?" }));
    await w.instinctSays("NEED_INPUT[INFO]: Please enter the code sent to the registered mobile");
    w.llm.reply(sup("abort", { to_user: "Okay, I've stopped." }));
    await w.userSays("I didn't get any message");
    expect((w.llm.input(-1)["latest_event"] as { text: string }).text).toBe("I didn't get any message");
  });
});

describe("a captcha whose picture hasn't been shown yet (spec-5, conc-7)", () => {
  it("a user message is not taken as the captcha answer; the prompt shows when the image arrives", async () => {
    w = await World.create();
    const jobId = await w.startJob();
    await w.instinctSays("NEED_INPUT[CAPTCHA]: I couldn't read the captcha. Screenshot attached.");
    expect((await w.job(jobId)).pending).toMatchObject({ type: "CAPTCHA", needsImage: true });
    const sent = w.outbound.sent.length;

    await w.userSays("any update?");
    expect(w.outbound.sent).toHaveLength(sent);
    expect((await w.lastAssistant()).text).toBe("Still working on it, I'll update you shortly.");
    expect((await w.job(jobId)).pending).toMatchObject({ type: "CAPTCHA", needsImage: true });

    await w.instinctSays("", "jobs/J1/captcha.png");
    expect((await w.lastAssistant()).text).toBe("The website wants you to type the text in this image. What does it say?");
    w.secrets.push("x7Kp2");
    await w.userSays("x7Kp2");
    expect(w.outbound.last()).toMatchObject({ kind: "CAPTCHA", text: "Captcha text: x7Kp2" });
  });
});
