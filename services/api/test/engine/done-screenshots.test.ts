// Which screenshots count towards a DONE: those sent with it or after it, not
// earlier ones (a captcha image must not pass for the confirmation page).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DONE_JSON, SECOND, World, sup } from "./harness.js";

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(async () => {
  await w.assertPrivacy();
});

describe("when a DONE is verified", () => {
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
    const jobId = await w.startJobWithPlan(
      { task_type: "STATUS_CHECK", goal: "Check the status of a complaint" },
      "What's the status of my complaint?",
    );
    await w.instinctSays(`DONE: ${DONE_JSON}`);
    expect((await w.job(jobId)).status).toBe("VERIFYING");
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Your complaint is in progress." }));
    await w.instinctSays("", `jobs/${jobId}/result.png`);
    expect((await w.job(jobId)).status).toBe("DONE");
  });
});

describe("what the supervisor is told after an earlier captcha image", () => {
  const DONE_ONE_SHOT = 'DONE: {"result":"ok","reference_id":"R1","page_url":"","screenshots":["confirmation"],"notes":""}';

  let jobId: string;
  beforeEach(async () => {
    jobId = await w.startJob();
    await w.instinctSays("", `jobs/${jobId}/captcha.png`);
    await w.instinctSays("STATUS: captcha accepted, submitting the form");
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
});
