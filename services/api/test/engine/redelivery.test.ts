// At-least-once delivery: an SQS message from Instinct, or the async process
// event for a user message, can arrive twice. Each is handled once.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { World, sup } from "./harness.js";

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(async () => {
  await w.assertPrivacy();
});

describe("the same message delivered twice", () => {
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

  it("the same process event delivered twice is handled once", async () => {
    w.secrets.push("482913");
    const jobId = await w.startJob();
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    const sk = await w.saveUserMessage("482913");
    await w.processMessage(sk);
    await w.processMessage(sk);
    expect(w.outbound.sent.filter((m) => m.kind === "OTP")).toHaveLength(1);
    expect(await w.kinds(jobId)).not.toContain("USER_WHILE_RUNNING");
    expect((await w.assistantTexts()).at(-1)).not.toBe("Still working on it, I'll update you shortly.");
  });
});
