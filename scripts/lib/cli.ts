// Entry-point plumbing shared by the dev scripts.

/**
 * Runs a script's main(). A failure prints "<label>: <message>" and exits 1.
 * Always exits explicitly: open SDK sockets or the REPL's stdin would
 * otherwise keep Node alive after main() returns.
 */
export function run(label: string, main: () => Promise<number | void>): void {
  main().then(
    (code) => process.exit(code ?? 0),
    (err: unknown) => {
      console.error(`${label}: ${(err as Error).message}`);
      process.exit(1);
    },
  );
}

/** Value of a "--flag <seconds>" option: a positive number, or undefined when the flag wasn't given. */
export function secondsOption(flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} needs a positive number of seconds, got "${raw}"`);
  return n;
}
