// The jobId of the last message sent to Instinct. The bridge cannot read
// DynamoDB, so screenshots are filed under this job (DECISIONS.md, Phases 2-5);
// the inbound Lambda uses the folder to tell which job an image belongs to
// (docs/ENGINE.md, "Which job a message belongs to"). Kept in a small file so
// a restart in the middle of a job keeps the same folder.

import { readFile, writeFile } from "node:fs/promises";
import { errInfo, type Log } from "./log.js";

const JOB_ID = /^[A-Za-z0-9#_-]{1,64}$/;

interface LastJob {
  get(): string | null;
  set(jobId: string): void;
}

export async function loadLastJob(file: string, log: Log): Promise<LastJob> {
  let current: string | null = null;
  try {
    const stored = (await readFile(file, "utf8")).trim();
    if (JOB_ID.test(stored)) current = stored;
  } catch {
    // First start, or the file was removed: screenshots go to UNASSIGNED until the next send.
  }
  return {
    get: () => current,
    set(jobId) {
      if (jobId === current || !JOB_ID.test(jobId)) return;
      current = jobId;
      writeFile(file, `${jobId}\n`, { mode: 0o600 }).catch((err: unknown) =>
        log.warn("could not save the last job id", { file, ...errInfo(err) }),
      );
    },
  };
}
