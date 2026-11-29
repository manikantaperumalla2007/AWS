import { afterEach, describe, expect, it, vi } from "vitest";
import { run, secondsOption } from "../lib/cli.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("secondsOption", () => {
  it("returns the number, or undefined when the flag was not given", () => {
    expect(secondsOption("--wait", "90")).toBe(90);
    expect(secondsOption("--wait", "0.5")).toBe(0.5);
    expect(secondsOption("--wait", undefined)).toBeUndefined();
  });

  it("rejects anything that is not a positive number, naming the flag", () => {
    for (const raw of ["0", "-5", "soon", "", "Infinity"]) {
      expect(() => secondsOption("--timeout", raw), raw).toThrow(`--timeout needs a positive number of seconds, got "${raw}"`);
    }
  });
});

describe("run", () => {
  /** Runs main through run() and resolves with what the process would have exited with and printed. */
  async function outcome(main: () => Promise<number | void>): Promise<{ code: number | undefined; errors: string[] }> {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => void errors.push(line));
    const code = await new Promise<number | undefined>((resolve) => {
      vi.spyOn(process, "exit").mockImplementation(((c?: number) => resolve(c)) as typeof process.exit);
      run("demo", main);
    });
    return { code, errors };
  }

  it("exits 0 when main finishes, or with the code main returns", async () => {
    expect(await outcome(async () => {})).toEqual({ code: 0, errors: [] });
    expect(await outcome(async () => 3)).toEqual({ code: 3, errors: [] });
  });

  it("prints the label and the message, not a stack trace, and exits 1 when main fails", async () => {
    expect(
      await outcome(async () => {
        throw new Error("no such job");
      }),
    ).toEqual({ code: 1, errors: ["demo: no such job"] });
  });
});
