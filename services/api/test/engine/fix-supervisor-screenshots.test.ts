// Review fix conc-2 (last part, relayed by F1): verifying a DONE, the supervisor
// is told only the screenshots that came with or after it, so an earlier captcha
// image doesn't pass for the confirmation screenshot.

import { afterEach, beforeEach, expect, it } from "vitest";
import { SECOND, World, sup } from "./harness.js";

const DONE_ONE_SHOT = 'DONE: {"result":"ok","reference_id":"R1","page_url":"","screenshots":["confirmation"],"notes":""}';

let w: World;
let jobId: string;
beforeEach(async () => {
  w = await World.create();
  jobId = await w.startJob();
  await w.instinctSays("", `jobs/${jobId}/captcha.png`);
  await w.instinctSays("STATUS: captcha accepted, submitting the form");
});
afterEach(async () => {
  await w.assertPrivacy();
});

it("the confirmation arrives: the supervisor sees 1 screenshot, not the captcha too", async () => {
  await w.instinctSays(DONE_ONE_SHOT);
  w.llm.reply(sup("final_to_user", { verified: true, to_user: "It's filed. Reference R1. Screenshots attached for your records." }));
  await w.instinctSays("", `jobs/${jobId}/confirmation.png`);
  expect(w.llm.input(-1)["screenshots_count"]).toBe(1);
});

it("no confirmation by the sweeper's check: the supervisor sees 0 screenshots", async () => {
  await w.instinctSays(DONE_ONE_SHOT);
  w.clock.advance(61 * SECOND);
  w.llm.reply(sup("reply_to_agent", { to_agent: "Please send the confirmation page screenshot." }));
  await w.sweep();
  expect(w.llm.input(-1)["latest_event"]).toMatchObject({ kind: "DONE" });
  expect(w.llm.input(-1)["screenshots_count"]).toBe(0);
});
