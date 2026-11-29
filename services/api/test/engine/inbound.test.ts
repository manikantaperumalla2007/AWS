import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { World, sup } from "./harness.js";

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(async () => {
  await w.assertPrivacy();
});

describe("inbound routing", () => {
  it("with no active job, messages are logged under UNASSIGNED as IGNORED, without their text", async () => {
    await w.instinctSays("STATUS: hello?", "jobs/JOLD/x.png");
    const events = await w.events("UNASSIGNED");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ from: "system", kind: "IGNORED", text: "[not stored]" });
    expect(events[0]!.meta).toMatchObject({
      waMessageId: "wamid.1",
      s3Key: "jobs/JOLD/x.png",
      lockHolder: null,
      length: 14,
      kinds: ["STATUS"],
    });
    expect(w.store.jobs.size).toBe(0);
  });

  it("first Instinct message moves SENT -> RUNNING and sets lastInstinctAt", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("STATUS: opened the website");
    const job = await w.job(jobId);
    expect(job.status).toBe("RUNNING");
    expect(job.lastInstinctAt).not.toBeNull();
    expect(await w.event(jobId, "STATUS")).toMatchObject({ from: "instinct", text: "STATUS: opened the website" });
  });

  it("STATUS text is never forwarded; stages go out once and never backwards", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("STATUS: Logging in with OTP");
    await w.instinctSays("STATUS: Filling the complaint form");
    await w.instinctSays("STATUS: signing in again after a timeout");
    await w.instinctSays("STATUS: Filling more fields");
    expect(await w.assistantTexts()).toEqual([
      "On it, opening the website now.",
      "Logging in to your account...",
      "Filling in your details...",
    ]);
    expect((await w.job(jobId)).stagesSent).toEqual(["started", "logging_in", "filling"]);
    expect((await w.events(jobId)).filter((e) => e.kind === "STAGE").map((e) => e.text)).toEqual([
      "started",
      "logging_in",
      "filling",
    ]);
  });

  it("IMPROVISED is appended to the site's improvisations (values masked)", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("IMPROVISED: searched for consumer 170012345678 via the site search");
    const site = await w.store.getSite("elec_complaint_mh");
    expect(site!.improvisations).toHaveLength(1);
    expect(site!.improvisations![0]).toMatchObject({ jobId, text: "searched for consumer {{consumer_number}} via the site search" });
  });

  it("one message with several prefixes becomes several events, handled in order", async () => {
    const jobId = await w.startJob();
    await w.instinctSays("", "jobs/J1/a.png");
    w.llm.reply(sup("final_to_user", { verified: true, to_user: "Done. Complaint number C-9." }));
    await w.instinctSays('*STATUS*: submitted\nDONE: {"result":"ok","reference_id":"C-9","screenshots":["confirmation"]}\nSTATUS: closing');
    const kinds = (await w.events(jobId)).filter((e) => e.from === "instinct").map((e) => e.kind);
    expect(kinds).toEqual(["IMAGE", "STATUS", "DONE", "STATUS"]);
    // The trailing STATUS arrives after the job ended: logged, not routed.
    expect((await w.job(jobId)).status).toBe("DONE");
    expect((await w.assistantTexts()).at(-1)).toBe("Done. Complaint number C-9.");
  });

  it("screenshots are always attached to the active job, whatever the text", async () => {
    const jobId = await w.startJob();
    w.llm.reply(sup("none"));
    await w.instinctSays("here is what I see", "jobs/J1/page.png");
    expect((await w.job(jobId)).screenshots).toEqual(["jobs/J1/page.png"]);
    expect((await w.event(jobId, "IMAGE")).meta).toMatchObject({ s3Key: "jobs/J1/page.png" });
  });

  it("an error in one event is logged and later events still run", async () => {
    const jobId = await w.startJob();
    // No scripted reply: the UNTAGGED supervisor call fails, the STATUS after it still sends its stage.
    await w.instinctSays("what now?\nSTATUS: filling the form");
    expect(await w.kinds(jobId)).toEqual(expect.arrayContaining(["ERROR", "STAGE"]));
    expect((await w.assistantTexts()).at(-1)).toBe("Filling in your details...");
  });

  it("Hinglish conversations get Hinglish templates", async () => {
    const jobId = await w.startJob();
    await w.store.setConversationLanguage(w.conversationId, "hinglish", "x");
    await w.instinctSays("NEED_INPUT[OTP]: OTP bheja XXXXXX3210");
    expect((await w.assistantTexts()).slice(-2)).toEqual([
      "Aapke account mein login kar rahe hain...",
      "Website ne aapke number 3210 pe OTP bheja hai. Bata doge? Kuch minute mein expire ho jayega.",
    ]);
    expect((await w.job(jobId)).pending?.type).toBe("OTP");
  });
});
