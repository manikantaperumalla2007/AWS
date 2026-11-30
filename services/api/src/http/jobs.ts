// GET /jobs/{jobId} and GET /jobs/{jobId}/events (the job log for the demo
// screen). The id pattern keeps the lock item "LOCK#instinct", which lives in
// the jobs table, out of reach. Guests read only guest jobs: owner jobs can
// hold screenshots of filled forms. Anything else is the same
// 404 {"error":"job not found"} an unknown id gets (the web app's connection
// check relies on that body).

import type { APIGatewayProxyEventV2 } from "aws-lambda";
import type { JobRecord } from "@govagent/shared";
import type { JobEventsResponse } from "../lib/api-types.js";
import { DEDUP_JOB_ID, QUOTA_JOB_ID } from "../lib/ports.js";
import type { RouteHandler } from "./app.js";
import { mayUse } from "./guest.js";
import { afterParam, JOB_ID_PATTERN, json, notFound, pathParam } from "./io.js";
import { toApiJobEvent, toJobResponse } from "./views.js";

const EVENT_PAGE_SIZE = 500;

/** Pseudo job ids in the job-events table that hold no job: never served, not even to the owner. */
const PSEUDO_JOB_IDS: ReadonlySet<string> = new Set([DEDUP_JOB_ID, QUOTA_JOB_ID]);

/**
 * The {jobId} path parameter. "DEDUP" and "QUOTA" match the id pattern but hold
 * Store.claimOnce markers and guest quota counters (keyed by IP), not job events.
 */
function jobIdParam(event: APIGatewayProxyEventV2): string {
  const jobId = pathParam(event, "jobId", JOB_ID_PATTERN, "job");
  if (PSEUDO_JOB_IDS.has(jobId)) throw notFound("job");
  return jobId;
}

/**
 * Job ids are short (read out in WhatsApp) and so guessable; guests' jobs hold their
 * own details (a vehicle number, a challan screenshot). So a guest must also name the
 * job's conversation (?conversationId=, an unguessable uuid only their browser has).
 */
function guestOwnsJob(event: APIGatewayProxyEventV2, job: JobRecord | null): job is JobRecord {
  const conversationId = event.queryStringParameters?.["conversationId"];
  return job !== null && job.guest === true && typeof conversationId === "string" && conversationId === job.conversationId;
}

export const getJob: RouteHandler = async (event, deps, caller) => {
  const jobId = jobIdParam(event);
  const job = await deps.store.getJob(jobId);
  if (!mayUse(caller, job) || (caller.kind === "guest" && !guestOwnsJob(event, job))) throw notFound("job");
  return json(200, await toJobResponse(job, deps.presigner));
};

/**
 * For the owner, no job lookup: an unknown id just has no events, and the log of
 * Instinct messages that arrived with no active job (jobId "UNASSIGNED") stays
 * readable. A guest needs a guest job, so UNASSIGNED and unknown ids are 404.
 */
export const listJobEvents: RouteHandler = async (event, deps, caller) => {
  const jobId = jobIdParam(event);
  const after = afterParam(event);
  if (caller.kind === "guest" && !guestOwnsJob(event, await deps.store.getJob(jobId))) throw notFound("job");
  const records = await deps.store.listEvents(jobId, { afterSk: after, limit: EVENT_PAGE_SIZE });
  const body: JobEventsResponse = {
    jobId,
    events: records.map(toApiJobEvent),
    cursor: records.at(-1)?.sk ?? after ?? null,
  };
  return json(200, body);
};
