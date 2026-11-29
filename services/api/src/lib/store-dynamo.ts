// DynamoDB implementation of Store (ports.ts). Every method is one request
// (plus pagination for lists). Conditional writes carry the concurrency rules
// from docs/ENGINE.md; a failed condition becomes false / null, never a throw.
//
// All non-key attribute names in expressions go through #placeholders, so
// reserved words (status, from, text, kind, language, region...) are safe.
// DynamoDB rejects placeholders an expression doesn't use, so names and values
// are only declared when the expression references them.
// Base-table reads are strongly consistent: the engine re-reads right after
// conditional writes from other Lambdas and must see them.

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
  type QueryCommandInput,
} from "@aws-sdk/lib-dynamodb";
import {
  LOCK_ITEM_ID,
  type ConversationRecord,
  type Improvisation,
  type JobCounters,
  type JobEventRecord,
  type JobRecord,
  type JobStatus,
  type Language,
  type MessageRecord,
  type SiteEntry,
  type SiteRecord,
  type Stage,
  type UserRecord,
} from "@govagent/shared";
import type { TableNames } from "./config.js";
import { ConflictError, type JobPatch, type Store } from "./ports.js";

/** GSI on govagent-jobs: PK status, SK createdAt. */
export const JOBS_BY_STATUS_INDEX = "byStatus";
/** Pseudo job id in govagent-job-events holding idempotency markers (claimOnce). */
export const DEDUP_JOB_ID = "DEDUP";

type Item = Record<string, unknown>;

/** { "#a": "a", ... } for fixed attribute names. */
const names = (...attrs: string[]): Record<string, string> =>
  Object.fromEntries(attrs.map((a) => [`#${a}`, a]));

function isConditionFailure(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === "ConditionalCheckFailedException";
}

/** Awaits a conditional write; null when its condition failed, other errors rethrown. */
async function unlessConditionFails<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (err) {
    if (isConditionFailure(err)) return null;
    throw err;
  }
}

/**
 * Builds "#x = :x" SET clauses for a plain attribute map, registering each
 * placeholder under `tag(attr, i)`. Undefined values are skipped: an
 * expression must not reference a value the marshaller removed.
 */
function setClauses(
  attrs: Record<string, unknown>,
  exprNames: Record<string, string>,
  exprValues: Record<string, unknown>,
  tag: (attr: string, i: number) => string,
  render: (attr: string, name: string, value: string) => string = (_a, n, v) => `${n} = ${v}`,
): string[] {
  const clauses: string[] = [];
  for (const [attr, value] of Object.entries(attrs)) {
    if (value === undefined) continue;
    const t = tag(attr, clauses.length);
    exprNames[`#${t}`] = attr;
    exprValues[`:${t}`] = value;
    clauses.push(render(attr, `#${t}`, `:${t}`));
  }
  return clauses;
}

export class DynamoStore implements Store {
  constructor(
    private readonly tables: TableNames,
    private readonly doc: DynamoDBDocumentClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    }),
  ) {}

  // --- helpers ---

  private async get(table: string, key: Item): Promise<Item | null> {
    const out = await this.doc.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }));
    return out.Item ?? null;
  }

  /** Follows LastEvaluatedKey until `limit` items are collected or the query is exhausted. */
  private async query(input: QueryCommandInput, limit: number): Promise<Item[]> {
    const items: Item[] = [];
    let start: Item | undefined;
    while (items.length < limit) {
      const out = await this.doc.send(
        new QueryCommand({
          ...input,
          Limit: limit - items.length,
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
      );
      items.push(...(out.Items ?? []));
      start = out.LastEvaluatedKey;
      if (!start) break;
    }
    return items.slice(0, limit);
  }

  /** Range query on a "<pk> + sk" table, ascending unless newestFirst, optionally only sk > afterSk. */
  private rangeQuery(
    table: string,
    pkName: string,
    pk: string,
    opts: { afterSk?: string | undefined; newestFirst?: boolean },
    limit: number,
  ): Promise<Item[]> {
    const after = opts.afterSk !== undefined;
    return this.query(
      {
        TableName: table,
        KeyConditionExpression: after ? "#pk = :pk AND #sk > :afterSk" : "#pk = :pk",
        ExpressionAttributeNames: { "#pk": pkName, ...(after ? { "#sk": "sk" } : {}) },
        ExpressionAttributeValues: { ":pk": pk, ...(after ? { ":afterSk": opts.afterSk } : {}) },
        ScanIndexForward: !opts.newestFirst,
        ConsistentRead: true,
      },
      limit,
    );
  }

  // --- users ---

  async putUser(user: UserRecord): Promise<void> {
    const done = await unlessConditionFails(
      this.doc.send(
        new PutCommand({ TableName: this.tables.users, Item: user, ConditionExpression: "attribute_not_exists(userId)" }),
      ),
    );
    if (!done) throw new ConflictError(`user ${user.userId} exists`);
  }

  async getUser(userId: string): Promise<UserRecord | null> {
    return (await this.get(this.tables.users, { userId })) as UserRecord | null;
  }

  async patchProfile(userId: string, set: Record<string, string>, remove: string[]): Promise<UserRecord | null> {
    // Remove wins over set for the same field (as in MemoryStore); DynamoDB
    // also rejects an update that touches one path twice.
    const removeFields = [...new Set(remove)];
    const setFields = Object.entries(set).filter(([field]) => !removeFields.includes(field));
    if (setFields.length === 0 && removeFields.length === 0) return this.getUser(userId);

    const exprNames: Record<string, string> = { "#profile": "profile" };
    const exprValues: Record<string, unknown> = {};
    const setParts = setFields.map(([field, value], i) => {
      exprNames[`#f${i}`] = field;
      exprValues[`:f${i}`] = value;
      return `#profile.#f${i} = :f${i}`;
    });
    const removeParts = removeFields.map((field, i) => {
      exprNames[`#r${i}`] = field;
      return `#profile.#r${i}`;
    });
    const update = [
      setParts.length ? `SET ${setParts.join(", ")}` : "",
      removeParts.length ? `REMOVE ${removeParts.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join(" ");

    const out = await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.users,
          Key: { userId },
          UpdateExpression: update,
          ConditionExpression: "attribute_exists(userId)",
          ExpressionAttributeNames: exprNames,
          ...(setParts.length ? { ExpressionAttributeValues: exprValues } : {}),
          ReturnValues: "ALL_NEW",
        }),
      ),
    );
    return (out?.Attributes as UserRecord | undefined) ?? null;
  }

  // --- conversations ---

  async putConversation(conversation: ConversationRecord): Promise<void> {
    const done = await unlessConditionFails(
      this.doc.send(
        new PutCommand({
          TableName: this.tables.conversations,
          Item: conversation,
          ConditionExpression: "attribute_not_exists(conversationId)",
        }),
      ),
    );
    if (!done) throw new ConflictError(`conversation ${conversation.conversationId} exists`);
  }

  async getConversation(conversationId: string): Promise<ConversationRecord | null> {
    return (await this.get(this.tables.conversations, { conversationId })) as ConversationRecord | null;
  }

  async setConversationLanguage(conversationId: string, language: Language, at: string): Promise<void> {
    // Conditional so a missing conversation is a no-op, not a new stub item.
    await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.conversations,
          Key: { conversationId },
          UpdateExpression: "SET #language = :language, #updatedAt = :at",
          ConditionExpression: "attribute_exists(conversationId)",
          ExpressionAttributeNames: names("language", "updatedAt"),
          ExpressionAttributeValues: { ":language": language, ":at": at },
        }),
      ),
    );
  }

  async touchConversation(conversationId: string, at: string): Promise<void> {
    await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.conversations,
          Key: { conversationId },
          UpdateExpression: "SET #updatedAt = :at",
          ConditionExpression: "attribute_exists(conversationId)",
          ExpressionAttributeNames: names("updatedAt"),
          ExpressionAttributeValues: { ":at": at },
        }),
      ),
    );
  }

  async claimConversation(conversationId: string, jobId: string, at: string): Promise<boolean> {
    const out = await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.conversations,
          Key: { conversationId },
          UpdateExpression: "SET #activeJobId = :jobId, #updatedAt = :at",
          ConditionExpression:
            "attribute_exists(conversationId) AND (attribute_not_exists(#activeJobId) OR #activeJobId = :null)",
          ExpressionAttributeNames: names("activeJobId", "updatedAt"),
          ExpressionAttributeValues: { ":jobId": jobId, ":at": at, ":null": null },
        }),
      ),
    );
    return out !== null;
  }

  async releaseConversation(
    conversationId: string,
    jobId: string,
    contextStartSk: string | null | undefined,
    at: string,
  ): Promise<boolean> {
    const withContext = contextStartSk !== undefined;
    const out = await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.conversations,
          Key: { conversationId },
          UpdateExpression: `SET #activeJobId = :null, #updatedAt = :at${withContext ? ", #contextStartSk = :contextStartSk" : ""}`,
          ConditionExpression: "#activeJobId = :jobId",
          ExpressionAttributeNames: names("activeJobId", "updatedAt", ...(withContext ? ["contextStartSk"] : [])),
          ExpressionAttributeValues: {
            ":jobId": jobId,
            ":at": at,
            ":null": null,
            ...(withContext ? { ":contextStartSk": contextStartSk } : {}),
          },
        }),
      ),
    );
    return out !== null;
  }

  // --- messages ---

  async putMessage(message: MessageRecord): Promise<void> {
    await this.doc.send(new PutCommand({ TableName: this.tables.messages, Item: message }));
  }

  async getMessage(conversationId: string, sk: string): Promise<MessageRecord | null> {
    return (await this.get(this.tables.messages, { conversationId, sk })) as MessageRecord | null;
  }

  async listMessages(conversationId: string, opts: { afterSk?: string; limit?: number } = {}): Promise<MessageRecord[]> {
    const items = await this.rangeQuery(this.tables.messages, "conversationId", conversationId, opts, opts.limit ?? 100);
    return items as unknown as MessageRecord[];
  }

  async lastMessages(conversationId: string, n: number, opts: { afterSk?: string } = {}): Promise<MessageRecord[]> {
    const newest = await this.rangeQuery(
      this.tables.messages,
      "conversationId",
      conversationId,
      { afterSk: opts.afterSk, newestFirst: true },
      n,
    );
    return newest.reverse() as unknown as MessageRecord[];
  }

  // --- jobs ---

  async createJob(job: JobRecord): Promise<boolean> {
    const out = await unlessConditionFails(
      this.doc.send(
        new PutCommand({ TableName: this.tables.jobs, Item: job, ConditionExpression: "attribute_not_exists(jobId)" }),
      ),
    );
    return out !== null;
  }

  async getJob(jobId: string): Promise<JobRecord | null> {
    if (jobId === LOCK_ITEM_ID) return null; // same table, but not a job
    return (await this.get(this.tables.jobs, { jobId })) as JobRecord | null;
  }

  async updateJob(
    jobId: string,
    patch: JobPatch,
    at: string,
    expectStatus?: readonly JobStatus[],
  ): Promise<JobRecord | null> {
    // Never give the lock item a status: that would put it in the byStatus GSI.
    if (jobId === LOCK_ITEM_ID) return null;
    // "IN ()" is invalid; an empty allow-list can never match anyway.
    if (expectStatus?.length === 0) return null;
    // JobPatch keys are plain identifiers, so each can be its own placeholder
    // (#status in the patch and in the condition is then the same name).
    const exprNames: Record<string, string> = names("updatedAt");
    const exprValues: Record<string, unknown> = { ":updatedAt": at };
    const sets = [...setClauses(patch, exprNames, exprValues, (attr) => attr), "#updatedAt = :updatedAt"];

    let condition = "attribute_exists(jobId)";
    if (expectStatus) {
      exprNames["#status"] = "status";
      const allowed = expectStatus.map((status, i) => {
        exprValues[`:s${i}`] = status;
        return `:s${i}`;
      });
      condition += ` AND #status IN (${allowed.join(", ")})`;
    }

    const out = await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.jobs,
          Key: { jobId },
          UpdateExpression: `SET ${sets.join(", ")}`,
          ConditionExpression: condition,
          ExpressionAttributeNames: exprNames,
          ExpressionAttributeValues: exprValues,
          ReturnValues: "ALL_NEW",
        }),
      ),
    );
    return (out?.Attributes as JobRecord | undefined) ?? null;
  }

  async addScreenshot(jobId: string, s3Key: string, at: string): Promise<number> {
    const out = await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.jobs,
          Key: { jobId },
          UpdateExpression: "SET #screenshots = list_append(if_not_exists(#screenshots, :empty), :keys), #updatedAt = :at",
          ConditionExpression: "attribute_exists(jobId)",
          ExpressionAttributeNames: names("screenshots", "updatedAt"),
          ExpressionAttributeValues: { ":empty": [], ":keys": [s3Key], ":at": at },
          ReturnValues: "UPDATED_NEW",
        }),
      ),
    );
    const screenshots = out?.Attributes?.["screenshots"];
    return Array.isArray(screenshots) ? screenshots.length : 0;
  }

  async incrementCounter(jobId: string, counter: keyof JobCounters, at: string, by = 1): Promise<number> {
    const out = await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.jobs,
          Key: { jobId },
          UpdateExpression: "SET #counters.#c = if_not_exists(#counters.#c, :zero) + :by, #updatedAt = :at",
          ConditionExpression: "attribute_exists(jobId)",
          ExpressionAttributeNames: { ...names("counters", "updatedAt"), "#c": counter },
          ExpressionAttributeValues: { ":zero": 0, ":by": by, ":at": at },
          ReturnValues: "UPDATED_NEW",
        }),
      ),
    );
    if (!out) throw new Error(`job ${jobId} not found`);
    const counters = out.Attributes?.["counters"] as Partial<JobCounters> | undefined;
    return Number(counters?.[counter] ?? 0);
  }

  async markStageSent(jobId: string, stage: Stage, at: string): Promise<boolean> {
    const out = await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.jobs,
          Key: { jobId },
          UpdateExpression:
            "SET #stagesSent = list_append(if_not_exists(#stagesSent, :empty), :stageList), #lastStageAt = :at, #updatedAt = :at",
          ConditionExpression: "attribute_exists(jobId) AND NOT contains(#stagesSent, :stage)",
          ExpressionAttributeNames: names("stagesSent", "lastStageAt", "updatedAt"),
          ExpressionAttributeValues: { ":empty": [], ":stageList": [stage], ":stage": stage, ":at": at },
        }),
      ),
    );
    return out !== null;
  }

  async jobsByStatus(status: JobStatus, limit = 25): Promise<JobRecord[]> {
    // GSIs can't be read consistently, hence no ConsistentRead here.
    const items = await this.query(
      {
        TableName: this.tables.jobs,
        IndexName: JOBS_BY_STATUS_INDEX,
        KeyConditionExpression: "#status = :status",
        ExpressionAttributeNames: names("status"),
        ExpressionAttributeValues: { ":status": status },
        ScanIndexForward: true, // oldest createdAt first
      },
      limit,
    );
    return items as unknown as JobRecord[];
  }

  // --- global Instinct lock ---
  // An item in the jobs table with only jobId, activeJobId and updatedAt.
  // It has no status/createdAt, so the byStatus GSI never indexes it.

  async getLockHolder(): Promise<string | null> {
    const item = await this.get(this.tables.jobs, { jobId: LOCK_ITEM_ID });
    const holder = item?.["activeJobId"];
    return typeof holder === "string" ? holder : null;
  }

  async acquireLock(jobId: string, at: string): Promise<boolean> {
    // UpdateItem creates the lock item on first use.
    const out = await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.jobs,
          Key: { jobId: LOCK_ITEM_ID },
          UpdateExpression: "SET #activeJobId = :jobId, #updatedAt = :at",
          ConditionExpression: "attribute_not_exists(#activeJobId) OR #activeJobId = :null",
          ExpressionAttributeNames: names("activeJobId", "updatedAt"),
          ExpressionAttributeValues: { ":jobId": jobId, ":at": at, ":null": null },
        }),
      ),
    );
    return out !== null;
  }

  async releaseLock(jobId: string, at: string): Promise<boolean> {
    const out = await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.jobs,
          Key: { jobId: LOCK_ITEM_ID },
          UpdateExpression: "SET #activeJobId = :null, #updatedAt = :at",
          ConditionExpression: "#activeJobId = :jobId",
          ExpressionAttributeNames: names("activeJobId", "updatedAt"),
          ExpressionAttributeValues: { ":jobId": jobId, ":at": at, ":null": null },
        }),
      ),
    );
    return out !== null;
  }

  // --- job events ---

  async putEvent(event: JobEventRecord): Promise<void> {
    await this.doc.send(new PutCommand({ TableName: this.tables.jobEvents, Item: event }));
  }

  async listEvents(jobId: string, opts: { afterSk?: string; limit?: number } = {}): Promise<JobEventRecord[]> {
    const items = await this.rangeQuery(this.tables.jobEvents, "jobId", jobId, opts, opts.limit ?? 500);
    return items as unknown as JobEventRecord[];
  }

  // --- idempotency ---

  async claimOnce(key: string, at: string): Promise<boolean> {
    const out = await unlessConditionFails(
      this.doc.send(
        new PutCommand({
          TableName: this.tables.jobEvents,
          Item: { jobId: DEDUP_JOB_ID, sk: key, at },
          ConditionExpression: "attribute_not_exists(sk)",
        }),
      ),
    );
    return out !== null;
  }

  // --- sites ---

  async listSites(): Promise<SiteRecord[]> {
    const items: Item[] = [];
    let start: Item | undefined;
    do {
      const out = await this.doc.send(
        new ScanCommand({ TableName: this.tables.sites, ConsistentRead: true, ...(start ? { ExclusiveStartKey: start } : {}) }),
      );
      items.push(...(out.Items ?? []));
      start = out.LastEvaluatedKey;
    } while (start);
    return items as unknown as SiteRecord[];
  }

  async getSite(siteId: string): Promise<SiteRecord | null> {
    return (await this.get(this.tables.sites, { siteId })) as SiteRecord | null;
  }

  async putSite(site: SiteEntry): Promise<void> {
    // UpdateItem instead of PutItem so improvisations logged by past jobs survive a re-seed.
    // A SiteRecord passed in only supplies improvisations if the site has none yet.
    // Indexed placeholders: SiteEntry keys contain underscores (task_types...).
    const { siteId, ...attrs } = site as SiteRecord;
    const exprNames: Record<string, string> = {};
    const exprValues: Record<string, unknown> = {};
    const sets = setClauses(
      attrs,
      exprNames,
      exprValues,
      (_attr, i) => `a${i}`,
      (attr, n, v) => (attr === "improvisations" ? `${n} = if_not_exists(${n}, ${v})` : `${n} = ${v}`),
    );
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tables.sites,
        Key: { siteId },
        UpdateExpression: `SET ${sets.join(", ")}`,
        ExpressionAttributeNames: exprNames,
        ExpressionAttributeValues: exprValues,
      }),
    );
  }

  async appendImprovisation(siteId: string, improvisation: Improvisation): Promise<void> {
    await unlessConditionFails(
      this.doc.send(
        new UpdateCommand({
          TableName: this.tables.sites,
          Key: { siteId },
          UpdateExpression: "SET #improvisations = list_append(if_not_exists(#improvisations, :empty), :items)",
          ConditionExpression: "attribute_exists(siteId)",
          ExpressionAttributeNames: names("improvisations"),
          ExpressionAttributeValues: { ":empty": [], ":items": [improvisation] },
        }),
      ),
    );
  }
}
