// Stored records -> HTTP response shapes (src/lib/api-types.ts). Screenshot
// keys become presigned URLs; job fields the UI doesn't need (plan free text,
// the pending prompt) are left out.

import type { JobEventRecord, JobRecord, MessageRecord } from "@govagent/shared";
import type { ApiJobEvent, ApiMessage, Attachment, JobResponse } from "../lib/api-types.js";
import type { Presigner } from "../lib/ports.js";

/** "<ISO timestamp>#<ulid>" -> the ISO timestamp. */
export function sortKeyTime(sk: string): string {
  const hash = sk.indexOf("#");
  return hash < 0 ? sk : sk.slice(0, hash);
}

export function toAttachments(keys: readonly string[], presigner: Presigner): Promise<Attachment[]> {
  return Promise.all(keys.map(async (key) => ({ key, url: await presigner.url(key) })));
}

export async function toApiMessage(message: MessageRecord, presigner: Presigner): Promise<ApiMessage> {
  return {
    sk: message.sk,
    role: message.role,
    text: message.text,
    attachments: await toAttachments(message.attachments, presigner),
    jobId: message.jobId,
    createdAt: sortKeyTime(message.sk),
  };
}

export async function toJobResponse(job: JobRecord, presigner: Presigner): Promise<JobResponse> {
  const { plan, counters } = job;
  return {
    jobId: job.jobId,
    conversationId: job.conversationId,
    status: job.status,
    plan: {
      task_type: plan.task_type,
      goal: plan.goal,
      authority: plan.authority,
      region: { state: plan.region.state, district: plan.region.district, city: plan.region.city },
      site_id: plan.site_id,
      start_url: plan.start_url,
      flow: [...plan.flow],
      fields_needed: [...plan.fields_needed],
      expected_output: plan.expected_output,
    },
    pending: job.pending ? { type: job.pending.type, askedAt: job.pending.askedAt } : null,
    counters: {
      routerExchanges: counters.routerExchanges,
      helpCount: counters.helpCount,
      retryCount: counters.retryCount,
    },
    stagesSent: [...job.stagesSent],
    screenshots: await toAttachments(job.screenshots, presigner),
    result: job.result,
    failure: job.failure,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

/** Events are returned as stored: they never hold filled messages or user secrets (docs/ENGINE.md). */
export function toApiJobEvent(event: JobEventRecord): ApiJobEvent {
  return {
    sk: event.sk,
    at: sortKeyTime(event.sk),
    from: event.from,
    kind: event.kind,
    text: event.text,
    meta: event.meta,
  };
}
