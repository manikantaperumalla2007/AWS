// Regression tests for review finding e2e-1: `chat --say ... --wait N` quit 5 s after
// the last reply, in the silent gap before a job's final message.

import type { JobStatus } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import { replySettled, waitForReplies } from "../lib/chat-session.js";

/**
 * Fake clock and server: sleep() advances time; replies arrive at the given times
 * (printed by the first poll at or after them); the job's status changes at given times.
 */
function timeline(replyTimes: number[], statusAt: Array<[at: number, status: JobStatus]>) {
  let t = 0;
  const printedAt: number[] = [];
  let next = 0;
  const status = () => statusAt.filter(([at]) => at <= t).at(-1)?.[1] ?? "RUNNING";
  return {
    printedAt,
    now: () => t,
    sleep: async (ms: number) => void (t += ms),
    poll: async () => {
      let n = 0;
      while (next < replyTimes.length && replyTimes[next]! <= t) {
        printedAt.push(t);
        next++;
        n++;
      }
      return n;
    },
    /** Settled the way chat.ts decides it: a reply since sending, and the job ended or waiting. */
    settled: () => replySettled("t0", printedAt.length > 0 ? "t1" : null, "J7K2Q9", async () => status()),
  };
}

describe("waitForReplies in --say mode (e2e-1)", () => {
  it("waits through the silent gap for the final message of the OTP journey", async () => {
    // Review's typical timeline after sending the OTP: 'Filling in...' at 2.6 s,
    // 'Submitting...' at 5 s, then 12.6 s of silence before the DONE message at 17.6 s.
    const f = timeline([2600, 5000, 17_600], [[17_500, "DONE"]]);
    const n = await waitForReplies(f.poll, { waitMs: 120_000, quietMs: 5000, pollMs: 1500, ...f, settled: f.settled });
    expect(n).toBe(3);
    // Final message printed at 18 s, then 5 s of quiet once settled.
    expect(f.printedAt.at(-1)).toBe(18_000);
    expect(f.now()).toBe(18_000 + 4500 + 1500);
  });

  it("stops 5 s after a question to the user (WAITING_USER), not before", async () => {
    const f = timeline([2000, 4000, 30_000], [[29_900, "WAITING_USER"]]);
    const n = await waitForReplies(f.poll, { waitMs: 120_000, quietMs: 5000, pollMs: 1500, ...f, settled: f.settled });
    expect(n).toBe(3);
    expect(f.now()).toBeGreaterThanOrEqual(30_000 + 5000);
    expect(f.now()).toBeLessThan(30_000 + 5000 + 1500);
  });

  it("gives the final message time to land when the job is seen DONE first", async () => {
    // The job is marked DONE just before its final message is saved.
    const f = timeline([2000, 10_600], [[8900, "DONE"]]);
    const n = await waitForReplies(f.poll, { waitMs: 120_000, quietMs: 5000, pollMs: 1500, ...f, settled: f.settled });
    expect(n).toBe(2);
  });

  it("keeps waiting while the job runs, up to --wait", async () => {
    const f = timeline([2000], []);
    const n = await waitForReplies(f.poll, { waitMs: 60_000, quietMs: 5000, pollMs: 1500, ...f, settled: f.settled });
    expect(n).toBe(1);
    expect(f.now()).toBeGreaterThanOrEqual(60_000);
  });

  it("re-arms the quiet period if the job leaves a settled state", async () => {
    const f = timeline([1500, 12_000], [
      [1500, "WAITING_USER"],
      [3000, "RUNNING"],
      [12_000, "DONE"],
    ]);
    const n = await waitForReplies(f.poll, { waitMs: 120_000, quietMs: 5000, pollMs: 1500, ...f, settled: f.settled });
    expect(n).toBe(2);
    expect(f.now()).toBe(12_000 + 4500 + 1500);
  });
});

describe("replySettled (e2e-1)", () => {
  const sent = "2026-11-29T10:00:00.000Z#01JUSER";
  const later = "2026-11-29T10:00:03.000Z#01JREPLY";
  const earlier = "2026-11-29T09:59:00.000Z#01JOLD";

  it("needs a reply newer than the message, and only then looks the job up", async () => {
    const lookups: string[] = [];
    const status = async (id: string) => {
      lookups.push(id);
      return "DONE" as const;
    };
    expect(await replySettled(sent, null, "J7K2Q9", status)).toBe(false);
    expect(await replySettled(sent, earlier, "J7K2Q9", status)).toBe(false);
    expect(lookups).toEqual([]);
    expect(await replySettled(sent, later, "J7K2Q9", status)).toBe(true);
    expect(lookups).toEqual(["J7K2Q9"]);
  });

  it("is settled for a reply with no job (a question or an error from planning)", async () => {
    expect(await replySettled(sent, later, null, async () => "RUNNING")).toBe(true);
  });

  it("is settled only for ended or waiting jobs", async () => {
    const cases: Array<[JobStatus, boolean]> = [
      ["QUEUED", false],
      ["SENT", false],
      ["RUNNING", false],
      ["VERIFYING", false],
      ["WAITING_USER", true],
      ["DONE", true],
      ["FAILED", true],
      ["ABORTED", true],
    ];
    for (const [status, settled] of cases) {
      expect(await replySettled(sent, later, "J7K2Q9", async () => status), status).toBe(settled);
    }
  });
});
