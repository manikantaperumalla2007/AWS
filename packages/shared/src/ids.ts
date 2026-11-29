import { randomInt } from "node:crypto";
import { ulid } from "ulid";

// No 0/O, 1/I/L: job ids are read and typed on a phone.
const JOB_ID_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

/** Short readable job id, e.g. "J7K2Q9" (Section 4). Use a conditional write to avoid collisions. */
export function newJobId(): string {
  let id = "J";
  for (let i = 0; i < 5; i++) id += JOB_ID_ALPHABET[randomInt(JOB_ID_ALPHABET.length)];
  return id;
}

/** Sort key "<ISO timestamp>#<ulid>" for messages and job events (Section 4). */
export function newSortKey(at: Date = new Date()): string {
  return `${at.toISOString()}#${ulid(at.getTime())}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
