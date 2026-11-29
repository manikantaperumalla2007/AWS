import { describe, expect, it } from "vitest";
import { createLog } from "../src/log.js";
import {
  abortableSleep,
  createPacer,
  parseOutbound,
  processNextOutbound,
  runOutboundLoop,
  type Clock,
  type OutboundDeps,
  type OutboundQueue,
  type ReceivedMessage,
} from "../src/outbound.js";

const JID = "919876543210@s.whatsapp.net";
const SECRET = "Name: Asha Rao, Mobile: 9800000001";

/** A clock whose sleep() just moves time forward. */
function fakeClock(start = 1_000_000): Clock & { sleeps: number[] } {
  let t = start;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => t,
    async sleep(ms) {
      sleeps.push(ms);
      t += ms;
    },
  };
}

const body = (jobId: string, text = SECRET, kind = "REPLY") =>
  JSON.stringify({ v: 1, jobId, kind, text, createdAt: "2026-11-29T10:00:00.000Z" });

/** Records every call in one list so the order of send and delete can be checked. */
function harness(opts: { bodies?: string[]; connected?: boolean; jid?: string | null; failSends?: number } = {}) {
  const calls: string[] = [];
  const lines: string[] = [];
  const sentAt: number[] = [];
  const jobs: string[] = [];
  const clock = fakeClock();
  const pending: ReceivedMessage[] = (opts.bodies ?? []).map((b, i) => ({
    messageId: `m${i}`,
    body: b,
    receiptHandle: `rh${i}`,
  }));
  let failSends = opts.failSends ?? 0;
  const state = { connected: opts.connected ?? true, jid: opts.jid === undefined ? JID : opts.jid };
  const queue: OutboundQueue & { onEmpty?: () => void } = {
    async receive() {
      calls.push("receive");
      const next = pending.shift();
      if (!next) queue.onEmpty?.();
      return next ?? null;
    },
    async remove(handle) {
      calls.push(`delete:${handle}`);
    },
  };
  const deps: OutboundDeps = {
    queue,
    wa: {
      isConnected: () => state.connected,
      async sendText(jid, text) {
        calls.push(`send:${jid}:${text.length}`);
        if (failSends-- > 0) throw new Error("socket closed");
        sentAt.push(clock.now());
      },
    },
    instinctJid: () => state.jid,
    pacer: createPacer(3000, clock),
    onSent: (jobId) => jobs.push(jobId),
    log: createLog((l) => lines.push(l)),
    clock,
    idleWaitMs: 2000,
  };
  return { deps, queue, calls, lines, sentAt, jobs, clock, state };
}

describe("createPacer", () => {
  it("does not wait before the first send, then keeps sends 3 s apart", async () => {
    const clock = fakeClock();
    const pacer = createPacer(3000, clock);
    await pacer.wait();
    expect(clock.sleeps).toEqual([]);
    pacer.markSent();
    await clock.sleep(1000);
    await pacer.wait();
    expect(clock.sleeps).toEqual([1000, 2000]);
    pacer.markSent();
    await clock.sleep(5000);
    await pacer.wait();
    expect(clock.sleeps).toEqual([1000, 2000, 5000]);
  });
});

describe("abortableSleep", () => {
  it("resolves early when aborted", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const sleeping = abortableSleep(60_000, controller.signal);
    controller.abort();
    await sleeping;
    expect(Date.now() - started).toBeLessThan(1000);
    await abortableSleep(60_000, controller.signal);
  });
});

describe("parseOutbound", () => {
  it("accepts a valid OutboundMessage", () => {
    const parsed = parseOutbound(body("J7K2Q9"));
    expect(parsed.ok && parsed.message.jobId).toBe("J7K2Q9");
  });
  it("reports bad JSON without quoting it", () => {
    const parsed = parseOutbound(`{"text": "${SECRET}"`);
    expect(parsed).toEqual({ ok: false, problems: ["body is not valid JSON"] });
  });
  it("names the bad fields, not their values", () => {
    const parsed = parseOutbound(JSON.stringify({ v: 2, jobId: "J1", kind: "SHOUT", text: SECRET, createdAt: "x" }));
    expect(parsed.ok).toBe(false);
    const problems = parsed.ok ? [] : parsed.problems;
    expect(problems.some((p) => p.startsWith("v:"))).toBe(true);
    expect(problems.some((p) => p.startsWith("kind:"))).toBe(true);
    expect(problems.join(" ")).not.toContain("Asha");
  });
});

describe("processNextOutbound", () => {
  it("sends, then deletes, then remembers the job", async () => {
    const h = harness({ bodies: [body("J7K2Q9")] });
    expect(await processNextOutbound(h.deps)).toBe("sent");
    expect(h.calls).toEqual(["receive", `send:${JID}:${SECRET.length}`, "delete:rh0"]);
    expect(h.jobs).toEqual(["J7K2Q9"]);
    expect(h.lines.join("\n")).not.toContain("Asha");
    expect(h.lines.some((l) => l.startsWith("INFO sent to Instinct"))).toBe(true);
  });

  it("does not receive while WhatsApp is disconnected", async () => {
    const h = harness({ bodies: [body("J1")], connected: false });
    expect(await processNextOutbound(h.deps)).toBe("not_ready");
    expect(h.calls).toEqual([]);
  });

  it("does not receive while the Instinct JID is not set", async () => {
    const h = harness({ bodies: [body("J1")], jid: null });
    expect(await processNextOutbound(h.deps)).toBe("not_ready");
    expect(h.calls).toEqual([]);
  });

  it("returns empty when the long poll brings nothing", async () => {
    const h = harness();
    expect(await processNextOutbound(h.deps)).toBe("empty");
  });

  it("deletes an invalid message without sending it", async () => {
    const h = harness({ bodies: ["not json"] });
    expect(await processNextOutbound(h.deps)).toBe("invalid");
    expect(h.calls).toEqual(["receive", "delete:rh0"]);
    expect(h.lines.some((l) => l.startsWith("ERROR invalid outbound message"))).toBe(true);
  });

  it("leaves the message in the queue when the send fails", async () => {
    const h = harness({ bodies: [body("J1")], failSends: 1 });
    expect(await processNextOutbound(h.deps)).toBe("send_failed");
    expect(h.calls).toEqual(["receive", `send:${JID}:${SECRET.length}`]);
    expect(h.jobs).toEqual([]);
    expect(h.lines.join("\n")).not.toContain("Asha");
  });

  it("does not send if WhatsApp dropped while waiting for the gap", async () => {
    const h = harness({ bodies: [body("J1"), body("J2")] });
    await processNextOutbound(h.deps);
    h.deps.clock.sleep = async () => {
      h.state.connected = false;
    };
    expect(await processNextOutbound(h.deps)).toBe("not_ready");
    expect(h.calls.filter((c) => c.startsWith("send"))).toHaveLength(1);
    expect(h.calls).not.toContain("delete:rh1");
  });
});

describe("runOutboundLoop", () => {
  it("sends queued messages in order, at least 3 s apart, and stops on abort", async () => {
    const h = harness({ bodies: [body("J1", "a"), body("J1", "bb"), body("J2", "ccc")] });
    const controller = new AbortController();
    h.queue.onEmpty = () => controller.abort();
    await runOutboundLoop(h.deps, controller.signal);
    expect(h.calls).toEqual([
      "receive",
      `send:${JID}:1`,
      "delete:rh0",
      "receive",
      `send:${JID}:2`,
      "delete:rh1",
      "receive",
      `send:${JID}:3`,
      "delete:rh2",
      "receive",
    ]);
    expect(h.jobs).toEqual(["J1", "J1", "J2"]);
    for (let i = 1; i < h.sentAt.length; i++) {
      expect((h.sentAt[i] ?? 0) - (h.sentAt[i - 1] ?? 0)).toBeGreaterThanOrEqual(3000);
    }
  });

  it("waits while disconnected, logs the pause once, and resumes when connected", async () => {
    const h = harness({ bodies: [body("J1")], connected: false });
    const controller = new AbortController();
    h.queue.onEmpty = () => controller.abort();
    let idleWaits = 0;
    const realSleep = h.deps.clock.sleep;
    h.deps.clock.sleep = async (ms, signal) => {
      if (ms === 2000 && ++idleWaits === 3) h.state.connected = true;
      await realSleep(ms, signal);
    };
    await runOutboundLoop(h.deps, controller.signal);
    expect(idleWaits).toBe(3);
    expect(h.calls).toEqual(["receive", `send:${JID}:${SECRET.length}`, "delete:rh0", "receive"]);
    expect(h.lines.filter((l) => l.startsWith("WARN outbound paused"))).toHaveLength(1);
    expect(h.lines.some((l) => l.startsWith("INFO outbound running"))).toBe(true);
  });

  it("survives queue errors", async () => {
    const h = harness();
    const controller = new AbortController();
    let receives = 0;
    h.deps.queue = {
      async receive() {
        if (++receives === 1) throw new Error("throttled");
        controller.abort();
        return null;
      },
      async remove() {},
    };
    await runOutboundLoop(h.deps, controller.signal);
    expect(receives).toBe(2);
    expect(h.lines.some((l) => l.startsWith("ERROR outbound queue error"))).toBe(true);
  });
});
