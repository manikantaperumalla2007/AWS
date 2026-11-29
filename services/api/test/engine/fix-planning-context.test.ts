// Review fix conc-9: a conversation still pointing at a finished job (endJob
// crashed before releasing it) is released with the planning context moved up
// to this message, so the old task and what was typed for it (an OTP) aren't
// planned again.

import { afterEach, expect, it } from "vitest";
import { World, readyPlan } from "./harness.js";

let w: World;
afterEach(async () => {
  await w.assertPrivacy();
});

it("planning after a finished-but-unreleased job sees only the new message", async () => {
  w = await World.create();
  w.secrets.push("482913");
  const jobId = await w.startJob();
  await w.instinctSays("NEED_INPUT[OTP]: OTP sent to XXXXXX3210");
  const otpSk = await w.userSays("482913");
  // endJob wrote the status, then the Lambda died before releasing the conversation.
  w.store.jobs.get(jobId)!.status = "DONE";

  w.llm.reply(readyPlan({ status: "clarify", message_to_user: "Anything else I can help with?" }));
  await w.userSays("thanks");
  expect((w.llm.input(-1)["conversation"] as Array<{ text: string }>).map((m) => m.text)).toEqual(["thanks"]);
  const conv = await w.store.getConversation(w.conversationId);
  expect(conv!.activeJobId).toBeNull();
  expect(conv!.contextStartSk).toBe(otpSk);
  expect(w.store.jobs.size).toBe(1); // the old complaint wasn't planned again
});
