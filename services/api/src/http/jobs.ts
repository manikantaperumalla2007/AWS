// GET /jobs/{jobId} and GET /jobs/{jobId}/events (the job log for the demo
// screen). The id pattern keeps the lock item "LOCK#instinct", which lives in
// the jobs table, out of reach.

import type { JobEventsResponse } from "../lib/api-types.js";
import type { RouteHandler } from "./app.js";
import { afterParam, JOB_ID_PATTERN, json, notFound, pathParam } from "./io.js";
import { toApiJobEvent, toJobResponse } from "./views.js";

const EVENT_PAGE_SIZE = 500;

export const getJob: RouteHandler = async (event, deps) => {
  const jobId = pathParam(event, "jobId", JOB_ID_PATTERN, "job");
  const job = await deps.store.getJob(jobId);
  if (!job) throw notFound("job");
  return json(200, await toJobResponse(job, deps.presigner));
};

/**
 * No job lookup: an unknown id just has no events, and the log of Instinct
 * messages that arrived with no active job (jobId "UNASSIGNED") stays readable.
 */
export const listJobEvents: RouteHandler = async (event, deps) => {
  const jobId = pathParam(event, "jobId", JOB_ID_PATTERN, "job");
  const after = afterParam(event);
  const records = await deps.store.listEvents(jobId, { afterSk: after, limit: EVENT_PAGE_SIZE });
  const body: JobEventsResponse = {
    jobId,
    events: records.map(toApiJobEvent),
    cursor: records.at(-1)?.sk ?? after ?? null,
  };
  return json(200, body);
};
