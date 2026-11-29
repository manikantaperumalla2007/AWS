// One-time codes stay on the code path: an OTP or captcha request under any
// label never goes to the supervisor, and a code the user types outside the
// open prompt (early, again, corrected, or as the answer to a router question)
// is hidden from the job log and the LLM.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { World, sup } from "./harness.js";

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(async () => {
  await w.assertPrivacy();
});

/** A job whose plan has no OTP login, so only a recent OTP prompt or forward makes a message look like a code. */
function startJobWithoutOtpLogin(): Promise<string> {
  return w.startJobWithPlan({ flow: ["FILL", "SUBMIT", "RETRIEVE"] });
}

describe("codes asked for under another label", () => {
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

  it("an OTP request under another label is hidden from later supervisor calls, like NEED_INPUT[OTP] is", async () => {
    w.codeOnly.push("OTP sent to the registered mobile");
    w.secrets.push("482913");
    await w.startJob();
    await w.instinctSays("NEED_INPUT[INFO]: Please provide the OTP sent to the registered mobile XXXXXX3210");
    await w.userSays("482913");
    w.llm.reply(sup("none"));
    await w.instinctSays("Logged in, opening the form");
    const asked = (w.llm.input(-1)["job_events"] as Array<{ kind: string; text: string }>).filter((e) => e.kind === "NEED_INPUT");
    expect(asked).toEqual([{ from: "instinct", kind: "NEED_INPUT", text: "[handled by code, not shown]" }]);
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

describe("codes typed outside the OTP prompt", () => {
  it("an OTP sent again or corrected after the forward is hidden from the log and the supervisor", async () => {
    w.secrets.push("482913", "482931");
    const jobId = await startJobWithoutOtpLogin();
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

  it("a code that loses the race to a later message is hidden, not logged in clear", async () => {
    w.secrets.push("482913");
    const jobId = await startJobWithoutOtpLogin();
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    const code = await w.saveUserMessage("482913");
    const chatter = await w.saveUserMessage("sent it");
    await w.processMessage(chatter); // wins the claim
    await w.processMessage(code);
    expect(await w.event(jobId, "USER_WHILE_RUNNING")).toMatchObject({ text: "[hidden]", meta: { sensitive: true, messageSk: code } });
  });

  it("a code typed before the OTP prompt arrived (SMS first) is hidden in a job that logs in with an OTP", async () => {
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
    await startJobWithoutOtpLogin();
    await w.instinctSays("STATUS: clicked send OTP");
    await w.userSays("775511");
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    await w.userSays("775511");
    w.llm.reply(sup("none"));
    await w.instinctSays("Logged in, opening the form");
    expect(w.llm.allText()).not.toContain("775511");
  });
});

describe("a router question that was really asking for a code", () => {
  it("a code given as the answer goes to Instinct as an OTP, never to the LLM", async () => {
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
    await w.startJob();
    w.llm.reply(sup("ask_user", { to_user: "The website sent a verification code to your phone. Can you share it?" }));
    await w.instinctSays("NEED_INPUT[INFO]: Please enter the code sent to the registered mobile");
    w.llm.reply(sup("abort", { to_user: "Okay, I've stopped." }));
    await w.userSays("I didn't get any message");
    expect((w.llm.input(-1)["latest_event"] as { text: string }).text).toBe("I didn't get any message");
  });
});
