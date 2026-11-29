// Review fixes spec-9, sec-8, sec-5: user chat lines reach the planner, the
// extractor and the supervisor only masked and redacted; the plan's goal and
// free_text never carry ID numbers; the supervisor sees the plan masked.

import { afterEach, describe, expect, it } from "vitest";
import { PROFILE, MINUTE, World, readyPlan, sup } from "./harness.js";

const AADHAAR = "2345 6789 0123";

function conversationTexts(input: Record<string, unknown>): string {
  return (input["conversation"] as Array<{ text: string }>).map((m) => m.text).join("\n");
}

let w: World;
afterEach(async () => {
  await w.assertPrivacy();
});

describe("planning and extractor input", () => {
  it("an Aadhaar and the mobile typed in the first message reach the planner hidden / as a placeholder", async () => {
    w = await World.create();
    w.secrets.push(AADHAAR);
    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "Which city is the connection in?" }));
    await w.userSays(`my mobile is 9876543210 and aadhaar ${AADHAAR}, my bill is wrong`);
    expect(conversationTexts(w.llm.input(0))).toBe("my mobile is {{mobile}} and aadhaar [ID hidden], my bill is wrong");
  });

  it("the extractor still gets the missing value, but not the Aadhaar", async () => {
    const { consumer_number: _, ...rest } = PROFILE;
    w = await World.create(rest);
    w.secrets.push(AADHAAR);
    w.llm.reply(readyPlan(), { values: { consumer_number: "170099988877" } });
    await w.userSays(`Bill is wrong. Consumer number 170099988877, aadhaar ${AADHAAR}`);
    const extractor = conversationTexts(w.llm.input(1));
    expect(extractor).toContain("170099988877");
    expect(extractor).toContain("[ID hidden]");
    expect((await w.store.getUser(w.userId))!.profile["consumer_number"]).toBe("170099988877");
  });

  it("an OTP sent after the job timed out never reaches the planner (sec-8 a)", async () => {
    w = await World.create();
    w.secrets.push("482913");
    await w.startJob();
    await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
    w.clock.advance(16 * MINUTE);
    await w.sweep();
    w.llm.reply(readyPlan({ status: "clarify", message_to_user: "What would you like me to do?" }));
    await w.userSays("482913");
    const planner = conversationTexts(w.llm.input(-1));
    expect(planner).toContain("[code hidden]");
  });

  it("ID numbers the planner copied into goal / free_text never reach Instinct or the job log", async () => {
    w = await World.create();
    w.secrets.push(AADHAAR);
    w.llm.reply(
      readyPlan({
        goal: `File a complaint for Aadhaar ${AADHAAR}`,
        free_text: { complaint: `My Aadhaar is ${AADHAAR}. The October bill is too high.` },
      }),
    );
    await w.userSays("My bill is wrong, please file a complaint");
    const jobId = (await w.store.getConversation(w.conversationId))!.activeJobId!;
    expect((await w.job(jobId)).plan.free_text).toEqual({ complaint: "My Aadhaar is [ID hidden]. The October bill is too high." });
    expect(w.outbound.last().text).not.toContain(AADHAAR);
    expect(w.outbound.last().text).toContain("My Aadhaar is [ID hidden]. The October bill is too high.");
  });
});

describe("supervisor input", () => {
  it("an Aadhaar typed while the job runs is hidden in the job log and from the supervisor (sec-8 b)", async () => {
    w = await World.create();
    w.secrets.push(AADHAAR);
    const jobId = await w.startJob();
    await w.userSays(`btw my aadhaar is ${AADHAAR} if needed`);
    expect((await w.event(jobId, "USER_WHILE_RUNNING")).text).toBe("btw my aadhaar is [ID hidden] if needed");
    w.llm.reply(sup("none"));
    await w.instinctSays("Opening the complaint form");
    expect(JSON.stringify(w.llm.input(-1)["chat_last_10"])).toContain("btw my aadhaar is [ID hidden] if needed");
  });

  it("profile values the planner wrote into free_text reach the supervisor as placeholders (sec-5)", async () => {
    w = await World.create();
    w.llm.reply(readyPlan({ free_text: { complaint: "Consumer 170012345678 (Asha Verma) says the October bill is too high." } }));
    await w.userSays("My consumer number is 170012345678 and my October bill is too high");
    w.llm.reply(sup("none"));
    await w.instinctSays("NEED_INPUT[INFO]: which month?");
    const plan = w.llm.input(-1)["plan"] as { free_text: Record<string, string> };
    expect(plan.free_text["complaint"]).toBe("Consumer {{consumer_number}} ({{full_name}}) says the October bill is too high.");
  });
});
