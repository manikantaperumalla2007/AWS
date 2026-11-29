// Live job log for the demo screen (PRD Phase 5).
//
//   npm run watch-job -- J7K2Q9          # follow until the job ends
//   npm run watch-job -- J7K2Q9 --once   # print what's there and exit
//   NO_COLOR=1 npm run watch-job -- J7K2Q9
//
// Polls GET /jobs/{id}/events every 2 s and prints each new event as
// "HH:MM:SS  from  KIND  text", plus job status changes from GET /jobs/{id}.
// Events never hold filled messages or OTPs (docs/ENGINE.md), so they are
// safe to show on a projector.

import { parseArgs } from "node:util";
import { TERMINAL_JOB_STATUSES } from "@govagent/shared";
import type { JobResponse } from "../services/api/src/lib/api-types.js";
import { ApiError, createApiClient, type ApiClient } from "./lib/api-client.js";
import { applyGovagentEnv, readEnvFile } from "./lib/env-file.js";
import { colourEnabled, formatEventLine, formatStatusChange, makePalette, type Palette } from "./lib/format.js";
import { LOCAL_ENV_FILE } from "./lib/paths.js";

const POLL_MS = 2000;
const USAGE = "Usage: npm run watch-job -- <jobId> [--once]";

class Watcher {
  private cursor: string | null = null;
  private status: string | null = null;
  private headerShown = false;

  constructor(
    private readonly api: ApiClient,
    private readonly jobId: string,
    private readonly p: Palette,
  ) {}

  /** null when there is no job record (e.g. the UNASSIGNED log of ignored Instinct messages). */
  private async job(): Promise<JobResponse | null> {
    try {
      return await this.api.getJob(this.jobId);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  /** Prints new events and a status change, if any. Returns the job (null if it has no record) and the events printed. */
  async tick(): Promise<{ job: JobResponse | null; printed: number }> {
    const job = await this.job();
    if (!this.headerShown && job) {
      console.log(this.p.bold(`Job ${job.jobId}: ${job.plan.goal || "(no goal)"}`));
      console.log(this.p.dim(`${job.plan.start_url ?? "site found by the agent"} | ${job.plan.authority}`));
      this.headerShown = true;
    }
    let printed = 0;
    for (;;) {
      const res = await this.api.listJobEvents(this.jobId, this.cursor);
      for (const e of res.events) console.log(formatEventLine(e, this.p));
      printed += res.events.length;
      const next = res.cursor ?? res.events[res.events.length - 1]?.sk ?? this.cursor;
      if (res.events.length === 0 || next === this.cursor) break;
      this.cursor = next;
    }
    if (job && job.status !== this.status) {
      console.log(formatStatusChange(job.updatedAt, this.status, job, this.p));
      this.status = job.status;
    }
    return { job, printed };
  }
}

const isTerminal = (status: string) => (TERMINAL_JOB_STATUSES as readonly string[]).includes(status);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { once: { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false } },
  });
  if (values.help) return console.log(USAGE);
  const jobId = positionals[0]?.trim();
  if (!jobId || positionals.length > 1) throw new Error(USAGE);

  applyGovagentEnv((await readEnvFile(LOCAL_ENV_FILE)) ?? {});
  const p = makePalette(colourEnabled());
  const watcher = new Watcher(await createApiClient(), jobId, p);

  const first = await watcher.tick();
  if (!first.job && first.printed === 0) throw new Error(`No job ${jobId} and no events for it.`);
  if (values.once) return;
  if (!first.job) console.log(p.dim("(no job record, showing events only)"));
  console.log(p.dim("Watching... Ctrl+C to stop."));

  // One more poll after the job ends, so trailing events (lock release, final message) show up.
  let endedPolls = first.job && isTerminal(first.job.status) ? 1 : 0;
  while (endedPolls < 2) {
    await sleep(POLL_MS);
    try {
      const { job } = await watcher.tick();
      if (job && isTerminal(job.status)) endedPolls++;
    } catch (err) {
      // A dropped request must not kill the demo screen: report and keep polling.
      console.log(p.red(`poll failed: ${(err as Error).message}`));
    }
  }
  console.log(p.bold("Job ended."));
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(`watch-job: ${(err as Error).message}`);
    process.exit(1);
  },
);
