// In-memory Store for tests. Mirrors the conditional semantics documented in
// ports.ts so engine tests exercise the same rules as DynamoDB. Returns deep
// copies so callers can't mutate stored state by accident.

import type {
  ConversationRecord,
  Improvisation,
  JobCounters,
  JobEventRecord,
  JobRecord,
  JobStatus,
  Language,
  MessageRecord,
  SiteEntry,
  SiteRecord,
  Stage,
  UserRecord,
} from "@govagent/shared";
import { ConflictError, DEDUP_JOB_ID, QUOTA_JOB_ID, type JobPatch, type Store } from "./ports.js";

const copy = <T>(v: T): T => structuredClone(v);

/** DynamoDB never writes undefined: an update leaves such an attribute as it was. */
const defined = <T extends object>(attrs: T): Partial<T> =>
  Object.fromEntries(Object.entries(attrs).filter(([, v]) => v !== undefined)) as Partial<T>;

/** A put on a "<pk> + sk" table: replaces the item with the same sk, keeps the list ascending. */
function putBySk<T extends { sk: string }>(list: T[], item: T): void {
  const i = list.findIndex((x) => x.sk === item.sk);
  if (i >= 0) list[i] = copy(item);
  else list.push(copy(item));
  list.sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0));
}

export class MemoryStore implements Store {
  readonly users = new Map<string, UserRecord>();
  readonly conversations = new Map<string, ConversationRecord>();
  readonly messages = new Map<string, MessageRecord[]>();
  readonly jobs = new Map<string, JobRecord>();
  readonly events = new Map<string, JobEventRecord[]>();
  readonly sites = new Map<string, SiteRecord>();
  lock: { activeJobId: string | null; updatedAt?: string } = { activeJobId: null };

  // --- users ---
  async putUser(user: UserRecord): Promise<void> {
    if (this.users.has(user.userId)) throw new ConflictError(`user ${user.userId} exists`);
    this.users.set(user.userId, copy(user));
  }
  async getUser(userId: string): Promise<UserRecord | null> {
    const u = this.users.get(userId);
    return u ? copy(u) : null;
  }
  async patchProfile(userId: string, set: Record<string, string>, remove: string[]): Promise<UserRecord | null> {
    const u = this.users.get(userId);
    if (!u) return null;
    for (const [k, v] of Object.entries(set)) u.profile[k] = v;
    for (const k of remove) delete u.profile[k];
    return copy(u);
  }

  // --- conversations ---
  async putConversation(c: ConversationRecord): Promise<void> {
    if (this.conversations.has(c.conversationId)) throw new ConflictError(`conversation ${c.conversationId} exists`);
    this.conversations.set(c.conversationId, copy(c));
  }
  async getConversation(id: string): Promise<ConversationRecord | null> {
    const c = this.conversations.get(id);
    return c ? copy(c) : null;
  }
  async setConversationLanguage(id: string, language: Language, at: string): Promise<void> {
    const c = this.conversations.get(id);
    if (c) Object.assign(c, { language, updatedAt: at });
  }
  async touchConversation(id: string, at: string): Promise<void> {
    const c = this.conversations.get(id);
    if (c) c.updatedAt = at;
  }
  async claimConversation(id: string, jobId: string, at: string): Promise<boolean> {
    const c = this.conversations.get(id);
    if (!c || c.activeJobId) return false;
    Object.assign(c, { activeJobId: jobId, updatedAt: at });
    return true;
  }
  async releaseConversation(
    id: string,
    jobId: string,
    contextStartSk: string | null | undefined,
    at: string,
  ): Promise<boolean> {
    const c = this.conversations.get(id);
    if (!c || c.activeJobId !== jobId) return false;
    c.activeJobId = null;
    c.updatedAt = at;
    if (contextStartSk !== undefined) c.contextStartSk = contextStartSk;
    return true;
  }

  // --- messages ---
  async putMessage(m: MessageRecord): Promise<void> {
    const list = this.messages.get(m.conversationId) ?? [];
    putBySk(list, m);
    this.messages.set(m.conversationId, list);
  }
  async getMessage(conversationId: string, sk: string): Promise<MessageRecord | null> {
    const m = (this.messages.get(conversationId) ?? []).find((x) => x.sk === sk);
    return m ? copy(m) : null;
  }
  async listMessages(conversationId: string, opts: { afterSk?: string; limit?: number } = {}): Promise<MessageRecord[]> {
    return (this.messages.get(conversationId) ?? [])
      .filter((m) => opts.afterSk === undefined || m.sk > opts.afterSk)
      .slice(0, opts.limit ?? 100)
      .map(copy);
  }
  async lastMessages(conversationId: string, n: number, opts: { afterSk?: string } = {}): Promise<MessageRecord[]> {
    const all = (this.messages.get(conversationId) ?? []).filter(
      (m) => opts.afterSk === undefined || m.sk > opts.afterSk,
    );
    return all.slice(Math.max(0, all.length - n)).map(copy);
  }

  // --- jobs ---
  async createJob(job: JobRecord): Promise<boolean> {
    if (this.jobs.has(job.jobId)) return false;
    this.jobs.set(job.jobId, copy(job));
    return true;
  }
  async getJob(jobId: string): Promise<JobRecord | null> {
    const j = this.jobs.get(jobId);
    return j ? copy(j) : null;
  }
  async updateJob(
    jobId: string,
    patch: JobPatch,
    at: string,
    expectStatus?: readonly JobStatus[],
  ): Promise<JobRecord | null> {
    const j = this.jobs.get(jobId);
    if (!j) return null;
    if (expectStatus && !expectStatus.includes(j.status)) return null;
    Object.assign(j, copy(defined(patch)), { updatedAt: at });
    return copy(j);
  }
  async addScreenshot(jobId: string, s3Key: string, at: string): Promise<number> {
    const j = this.jobs.get(jobId);
    if (!j) return 0;
    j.screenshots.push(s3Key);
    j.updatedAt = at;
    return j.screenshots.length;
  }
  async incrementCounter(jobId: string, counter: keyof JobCounters, at: string, by = 1): Promise<number> {
    const j = this.jobs.get(jobId);
    if (!j) throw new Error(`job ${jobId} not found`);
    j.counters[counter] = (j.counters[counter] ?? 0) + by;
    j.updatedAt = at;
    return j.counters[counter];
  }
  async markStageSent(jobId: string, stage: Stage, at: string): Promise<boolean> {
    const j = this.jobs.get(jobId);
    if (!j || j.stagesSent.includes(stage)) return false;
    j.stagesSent.push(stage);
    j.lastStageAt = at;
    j.updatedAt = at;
    return true;
  }
  async jobsByStatus(status: JobStatus, limit = 25): Promise<JobRecord[]> {
    return [...this.jobs.values()]
      .filter((j) => j.status === status)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
      .slice(0, limit)
      .map(copy);
  }

  // --- lock ---
  async getLockHolder(): Promise<string | null> {
    return this.lock.activeJobId;
  }
  async acquireLock(jobId: string, at: string): Promise<boolean> {
    if (this.lock.activeJobId) return false;
    this.lock = { activeJobId: jobId, updatedAt: at };
    return true;
  }
  async releaseLock(jobId: string, at: string): Promise<boolean> {
    if (this.lock.activeJobId !== jobId) return false;
    this.lock = { activeJobId: null, updatedAt: at };
    return true;
  }

  // --- events ---
  async putEvent(e: JobEventRecord): Promise<void> {
    const list = this.events.get(e.jobId) ?? [];
    putBySk(list, e);
    this.events.set(e.jobId, list);
  }
  async listEvents(jobId: string, opts: { afterSk?: string; limit?: number } = {}): Promise<JobEventRecord[]> {
    return (this.events.get(jobId) ?? [])
      .filter((e) => opts.afterSk === undefined || e.sk > opts.afterSk)
      .slice(0, opts.limit ?? 500)
      .map(copy);
  }

  // --- idempotency ---
  // Markers share the job-events table, as in DynamoDB: listEvents(DEDUP_JOB_ID) returns them.
  async claimOnce(key: string, at: string): Promise<boolean> {
    const markers = this.events.get(DEDUP_JOB_ID) ?? [];
    if (markers.some((m) => m.sk === key)) return false;
    putBySk(markers, { jobId: DEDUP_JOB_ID, sk: key, at } as unknown as JobEventRecord);
    this.events.set(DEDUP_JOB_ID, markers);
    return true;
  }

  // --- guest quotas ---
  // Counters share the job-events table, as in DynamoDB: listEvents(QUOTA_JOB_ID) returns them.
  async consumeQuota(key: string, limit: number, at: string): Promise<boolean> {
    const counters = this.events.get(QUOTA_JOB_ID) ?? [];
    const item = counters.find((c) => c.sk === key) as unknown as { n: number; at: string } | undefined;
    const n = item?.n ?? 0;
    if (!(n < limit)) return false;
    if (item) Object.assign(item, { n: n + 1, at });
    else putBySk(counters, { jobId: QUOTA_JOB_ID, sk: key, n: 1, at } as unknown as JobEventRecord);
    this.events.set(QUOTA_JOB_ID, counters);
    return true;
  }

  // --- sites ---
  async listSites(): Promise<SiteRecord[]> {
    return [...this.sites.values()].map(copy);
  }
  async getSite(siteId: string): Promise<SiteRecord | null> {
    const s = this.sites.get(siteId);
    return s ? copy(s) : null;
  }
  async putSite(site: SiteEntry): Promise<void> {
    // An update, not a replace: attributes the entry doesn't give stay, and so do improvisations.
    const existing = this.sites.get(site.siteId);
    this.sites.set(site.siteId, {
      ...existing,
      ...copy(defined(site)),
      ...(existing?.improvisations ? { improvisations: existing.improvisations } : {}),
    } as SiteRecord);
  }
  async appendImprovisation(siteId: string, imp: Improvisation): Promise<void> {
    const s = this.sites.get(siteId);
    if (!s) return;
    s.improvisations = [...(s.improvisations ?? []), copy(imp)];
  }
}
