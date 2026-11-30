import {
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { LOCK_ITEM_ID, type JobRecord, type SiteEntry } from "@govagent/shared";
import { describe, expect, it } from "vitest";
import type { TableNames } from "../src/lib/config.js";
import { ConflictError } from "../src/lib/ports.js";
import { DynamoStore } from "../src/lib/store-dynamo.js";

const tables: TableNames = {
  users: "t-users",
  conversations: "t-conversations",
  messages: "t-messages",
  jobs: "t-jobs",
  jobEvents: "t-job-events",
  sites: "t-sites",
};

const AT = "2026-11-29T10:00:00.000Z";

type Command = GetCommand | PutCommand | QueryCommand | ScanCommand | UpdateCommand;
type Reply = Record<string, unknown> | Error;

const conditionFailed = () =>
  Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" });
const throttled = () => Object.assign(new Error("slow down"), { name: "ProvisionedThroughputExceededException" });

// Words that may appear bare in an expression: functions, keywords and key
// attributes. Anything else must go through a #placeholder (reserved words).
const BARE_OK = new Set([
  "SET", "REMOVE", "ADD", "AND", "OR", "NOT", "IN",
  "attribute_exists", "attribute_not_exists", "if_not_exists", "list_append", "contains",
  "userId", "conversationId", "jobId", "siteId", "sk",
]);

/** DynamoDB rejects undeclared and unused placeholders; check both, plus bare attribute names. */
function checkExpressions(input: Record<string, unknown>): void {
  const exprs = ["UpdateExpression", "ConditionExpression", "KeyConditionExpression"]
    .map((k) => input[k])
    .filter((e): e is string => typeof e === "string")
    .join(" ");
  const used = (re: RegExp) => [...new Set(exprs.match(re) ?? [])].sort();
  const declared = (k: string) => Object.keys((input[k] as object | undefined) ?? {}).sort();
  expect(declared("ExpressionAttributeNames")).toEqual(used(/#[A-Za-z0-9_]+/g));
  expect(declared("ExpressionAttributeValues")).toEqual(used(/:[A-Za-z0-9_]+/g));
  const bare = exprs.replace(/[#:][A-Za-z0-9_]+/g, "").match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  expect(bare.filter((w) => !BARE_OK.has(w))).toEqual([]);
}

/** Fake DocumentClient: records commands, replies with canned outputs (or throws them). */
function fake(...replies: Reply[]) {
  const sent: Command[] = [];
  const doc = {
    send: async (cmd: Command) => {
      checkExpressions(cmd.input as Record<string, unknown>);
      sent.push(cmd);
      const reply = replies.shift() ?? {};
      if (reply instanceof Error) throw reply;
      return reply;
    },
  } as unknown as DynamoDBDocumentClient;
  const store = new DynamoStore(tables, doc);
  /** The i-th command's input, checked to be of the given command class. */
  const input = <C extends Command>(i: number, type: new (...args: never[]) => C): C["input"] => {
    const cmd = sent[i];
    expect(cmd).toBeInstanceOf(type);
    return (cmd as C).input;
  };
  return { store, sent, input };
}

function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    jobId: "J7K2Q9",
    conversationId: "c1",
    userId: "u1",
    status: "QUEUED",
    plan: {} as JobRecord["plan"],
    pending: null,
    counters: { routerExchanges: 0, helpCount: 0, retryCount: 0 },
    screenshots: [],
    result: null,
    failure: null,
    stagesSent: [],
    chatStartSk: null,
    sentAt: null,
    lastInstinctAt: null,
    lastUserAt: null,
    lastStageAt: null,
    verifyingSince: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

describe("users", () => {
  it("putUser is a conditional create", async () => {
    const { store, input } = fake();
    const user = { userId: "u1", profile: { full_name: "A" }, createdAt: AT };
    await store.putUser(user);
    expect(input(0, PutCommand)).toEqual({
      TableName: "t-users",
      Item: user,
      ConditionExpression: "attribute_not_exists(userId)",
    });
  });

  it("putUser on an existing id throws ConflictError; other errors pass through", async () => {
    await expect(fake(conditionFailed()).store.putUser({ userId: "u1", profile: {}, createdAt: AT })).rejects.toThrow(
      ConflictError,
    );
    await expect(fake(throttled()).store.putUser({ userId: "u1", profile: {}, createdAt: AT })).rejects.toThrow(
      "slow down",
    );
  });

  it("getUser reads consistently and maps a missing item to null", async () => {
    const user = { userId: "u1", profile: {}, createdAt: AT };
    const { store, input } = fake({ Item: user }, {});
    expect(await store.getUser("u1")).toEqual(user);
    expect(input(0, GetCommand)).toEqual({ TableName: "t-users", Key: { userId: "u1" }, ConsistentRead: true });
    expect(await store.getUser("u2")).toBeNull();
  });

  it("patchProfile sets and removes fields in one update; remove wins", async () => {
    const updated = { userId: "u1", profile: { mobile: "9" }, createdAt: AT };
    const { store, input } = fake({ Attributes: updated });
    expect(await store.patchProfile("u1", { mobile: "9", city: "Pune" }, ["email", "city"])).toEqual(updated);
    expect(input(0, UpdateCommand)).toEqual({
      TableName: "t-users",
      Key: { userId: "u1" },
      UpdateExpression: "SET #profile.#f0 = :f0 REMOVE #profile.#r0, #profile.#r1",
      ConditionExpression: "attribute_exists(userId)",
      ExpressionAttributeNames: { "#profile": "profile", "#f0": "mobile", "#r0": "email", "#r1": "city" },
      ExpressionAttributeValues: { ":f0": "9" },
      ReturnValues: "ALL_NEW",
    });
  });

  it("patchProfile with only removals sends no values", async () => {
    const { store, input } = fake({ Attributes: { userId: "u1", profile: {}, createdAt: AT } });
    await store.patchProfile("u1", {}, ["email"]);
    expect(input(0, UpdateCommand).UpdateExpression).toBe("REMOVE #profile.#r0");
    expect(input(0, UpdateCommand).ExpressionAttributeValues).toBeUndefined();
  });

  it("patchProfile returns null for a missing user", async () => {
    expect(await fake(conditionFailed()).store.patchProfile("u9", { mobile: "1" }, [])).toBeNull();
  });

  it("patchProfile with nothing to change just reads the user", async () => {
    const user = { userId: "u1", profile: {}, createdAt: AT };
    const { store, input } = fake({ Item: user });
    expect(await store.patchProfile("u1", {}, [])).toEqual(user);
    expect(input(0, GetCommand).Key).toEqual({ userId: "u1" });
  });
});

describe("conversations", () => {
  const conversation = {
    conversationId: "c1",
    userId: "u1",
    language: null,
    activeJobId: null,
    contextStartSk: null,
    createdAt: AT,
    updatedAt: AT,
  };

  it("putConversation is a conditional create", async () => {
    const { store, input } = fake();
    await store.putConversation(conversation);
    expect(input(0, PutCommand)).toEqual({
      TableName: "t-conversations",
      Item: conversation,
      ConditionExpression: "attribute_not_exists(conversationId)",
    });
    await expect(fake(conditionFailed()).store.putConversation(conversation)).rejects.toThrow(ConflictError);
  });

  it("getConversation", async () => {
    const { store, input } = fake({ Item: conversation });
    expect(await store.getConversation("c1")).toEqual(conversation);
    expect(input(0, GetCommand)).toEqual({
      TableName: "t-conversations",
      Key: { conversationId: "c1" },
      ConsistentRead: true,
    });
  });

  it("setConversationLanguage sets language and updatedAt, never creating an item", async () => {
    const { store, input } = fake(conditionFailed());
    await expect(store.setConversationLanguage("c1", "hinglish", AT)).resolves.toBeUndefined();
    expect(input(0, UpdateCommand)).toEqual({
      TableName: "t-conversations",
      Key: { conversationId: "c1" },
      UpdateExpression: "SET #language = :language, #updatedAt = :at",
      ConditionExpression: "attribute_exists(conversationId)",
      ExpressionAttributeNames: { "#language": "language", "#updatedAt": "updatedAt" },
      ExpressionAttributeValues: { ":language": "hinglish", ":at": AT },
    });
  });

  it("touchConversation sets updatedAt only", async () => {
    const { store, input } = fake();
    await store.touchConversation("c1", AT);
    expect(input(0, UpdateCommand)).toMatchObject({
      UpdateExpression: "SET #updatedAt = :at",
      ConditionExpression: "attribute_exists(conversationId)",
      ExpressionAttributeValues: { ":at": AT },
    });
  });

  it("claimConversation only takes a free conversation", async () => {
    const { store, input } = fake({}, conditionFailed());
    expect(await store.claimConversation("c1", "J1", AT)).toBe(true);
    expect(input(0, UpdateCommand)).toEqual({
      TableName: "t-conversations",
      Key: { conversationId: "c1" },
      UpdateExpression: "SET #activeJobId = :jobId, #updatedAt = :at",
      ConditionExpression:
        "attribute_exists(conversationId) AND (attribute_not_exists(#activeJobId) OR #activeJobId = :null)",
      ExpressionAttributeNames: { "#activeJobId": "activeJobId", "#updatedAt": "updatedAt" },
      ExpressionAttributeValues: { ":jobId": "J1", ":at": AT, ":null": null },
    });
    expect(await store.claimConversation("c1", "J2", AT)).toBe(false);
  });

  it("releaseConversation sets contextStartSk when given (string or null)", async () => {
    const { store, input } = fake({}, {});
    expect(await store.releaseConversation("c1", "J1", "sk-9", AT)).toBe(true);
    expect(input(0, UpdateCommand)).toEqual({
      TableName: "t-conversations",
      Key: { conversationId: "c1" },
      UpdateExpression: "SET #activeJobId = :null, #updatedAt = :at, #contextStartSk = :contextStartSk",
      ConditionExpression: "#activeJobId = :jobId",
      ExpressionAttributeNames: {
        "#activeJobId": "activeJobId",
        "#updatedAt": "updatedAt",
        "#contextStartSk": "contextStartSk",
      },
      ExpressionAttributeValues: { ":jobId": "J1", ":at": AT, ":null": null, ":contextStartSk": "sk-9" },
    });
    await store.releaseConversation("c1", "J1", null, AT);
    expect(input(1, UpdateCommand).ExpressionAttributeValues).toMatchObject({ ":contextStartSk": null });
  });

  it("releaseConversation leaves contextStartSk alone when undefined, false if another job holds it", async () => {
    const { store, input } = fake(conditionFailed());
    expect(await store.releaseConversation("c1", "J1", undefined, AT)).toBe(false);
    expect(input(0, UpdateCommand).UpdateExpression).toBe("SET #activeJobId = :null, #updatedAt = :at");
  });

  it("conditional methods rethrow errors that are not condition failures", async () => {
    await expect(fake(throttled()).store.claimConversation("c1", "J1", AT)).rejects.toThrow("slow down");
  });
});

describe("messages", () => {
  const msg = (sk: string) => ({ conversationId: "c1", sk, role: "user" as const, text: "hi", attachments: [], jobId: null });

  it("putMessage and getMessage", async () => {
    const { store, input } = fake({}, { Item: msg("s1") });
    await store.putMessage(msg("s1"));
    expect(input(0, PutCommand)).toEqual({ TableName: "t-messages", Item: msg("s1") });
    expect(await store.getMessage("c1", "s1")).toEqual(msg("s1"));
    expect(input(1, GetCommand)).toEqual({
      TableName: "t-messages",
      Key: { conversationId: "c1", sk: "s1" },
      ConsistentRead: true,
    });
  });

  it("listMessages queries ascending with the default limit", async () => {
    const { store, input } = fake({ Items: [msg("s1")] });
    expect(await store.listMessages("c1")).toEqual([msg("s1")]);
    expect(input(0, QueryCommand)).toEqual({
      TableName: "t-messages",
      KeyConditionExpression: "#pk = :pk",
      ExpressionAttributeNames: { "#pk": "conversationId" },
      ExpressionAttributeValues: { ":pk": "c1" },
      ScanIndexForward: true,
      ConsistentRead: true,
      Limit: 100,
    });
  });

  it("listMessages follows LastEvaluatedKey after a cursor", async () => {
    const page2Key = { conversationId: "c1", sk: "s2" };
    const { store, input, sent } = fake(
      { Items: [msg("s2")], LastEvaluatedKey: page2Key },
      { Items: [msg("s3"), msg("s4")] },
    );
    expect(await store.listMessages("c1", { afterSk: "s1", limit: 3 })).toEqual([msg("s2"), msg("s3"), msg("s4")]);
    expect(sent).toHaveLength(2);
    expect(input(0, QueryCommand)).toMatchObject({
      KeyConditionExpression: "#pk = :pk AND #sk > :afterSk",
      ExpressionAttributeNames: { "#pk": "conversationId", "#sk": "sk" },
      ExpressionAttributeValues: { ":pk": "c1", ":afterSk": "s1" },
      Limit: 3,
    });
    expect(input(0, QueryCommand).ExclusiveStartKey).toBeUndefined();
    expect(input(1, QueryCommand)).toMatchObject({ ExclusiveStartKey: page2Key, Limit: 2 });
  });

  it("lastMessages reads newest first, stops at n and returns ascending", async () => {
    const { store, input, sent } = fake({ Items: [msg("s9"), msg("s8")], LastEvaluatedKey: { sk: "s8" } });
    expect(await store.lastMessages("c1", 2, { afterSk: "s1" })).toEqual([msg("s8"), msg("s9")]);
    expect(sent).toHaveLength(1);
    expect(input(0, QueryCommand)).toMatchObject({
      KeyConditionExpression: "#pk = :pk AND #sk > :afterSk",
      ExpressionAttributeValues: { ":pk": "c1", ":afterSk": "s1" },
      ScanIndexForward: false,
      Limit: 2,
    });
  });

  it("lastMessages with n = 0 makes no request", async () => {
    const { store, sent } = fake();
    expect(await store.lastMessages("c1", 0)).toEqual([]);
    expect(sent).toHaveLength(0);
  });
});

describe("jobs", () => {
  it("createJob is a conditional create", async () => {
    const { store, input } = fake({}, conditionFailed());
    expect(await store.createJob(job())).toBe(true);
    expect(input(0, PutCommand)).toEqual({
      TableName: "t-jobs",
      Item: job(),
      ConditionExpression: "attribute_not_exists(jobId)",
    });
    expect(await store.createJob(job())).toBe(false);
  });

  it("getJob reads the job and never returns the lock item", async () => {
    const { store, input, sent } = fake({ Item: job() });
    expect(await store.getJob("J7K2Q9")).toEqual(job());
    expect(input(0, GetCommand)).toEqual({ TableName: "t-jobs", Key: { jobId: "J7K2Q9" }, ConsistentRead: true });
    expect(await store.getJob(LOCK_ITEM_ID)).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("updateJob sets each patch key and updatedAt, conditional on the expected statuses", async () => {
    const after = job({ status: "RUNNING" });
    const { store, input } = fake({ Attributes: after });
    const out = await store.updateJob(
      "J7K2Q9",
      { status: "RUNNING", pending: null, lastUserAt: AT, lastInstinctAt: undefined },
      AT,
      ["WAITING_USER", "SENT"],
    );
    expect(out).toEqual(after);
    expect(input(0, UpdateCommand)).toEqual({
      TableName: "t-jobs",
      Key: { jobId: "J7K2Q9" },
      UpdateExpression: "SET #status = :status, #pending = :pending, #lastUserAt = :lastUserAt, #updatedAt = :updatedAt",
      ConditionExpression: "attribute_exists(jobId) AND #status IN (:s0, :s1)",
      ExpressionAttributeNames: {
        "#status": "status",
        "#pending": "pending",
        "#lastUserAt": "lastUserAt",
        "#updatedAt": "updatedAt",
      },
      ExpressionAttributeValues: {
        ":status": "RUNNING",
        ":pending": null,
        ":lastUserAt": AT,
        ":updatedAt": AT,
        ":s0": "WAITING_USER",
        ":s1": "SENT",
      },
      ReturnValues: "ALL_NEW",
    });
  });

  it("updateJob without expectStatus only requires the job to exist", async () => {
    const { store, input } = fake({ Attributes: job() });
    await store.updateJob("J7K2Q9", { failure: { code: "TIMEOUT", reason: "x" } }, AT);
    expect(input(0, UpdateCommand)).toMatchObject({
      UpdateExpression: "SET #failure = :failure, #updatedAt = :updatedAt",
      ConditionExpression: "attribute_exists(jobId)",
      ExpressionAttributeValues: { ":failure": { code: "TIMEOUT", reason: "x" }, ":updatedAt": AT },
    });
  });

  it("updateJob returns null on a failed condition, an empty allow-list or the lock id", async () => {
    const { store, sent } = fake(conditionFailed());
    expect(await store.updateJob("J7K2Q9", { status: "DONE" }, AT, ["RUNNING"])).toBeNull();
    expect(await store.updateJob("J7K2Q9", { status: "DONE" }, AT, [])).toBeNull();
    expect(await store.updateJob(LOCK_ITEM_ID, { status: "DONE" }, AT)).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("addScreenshot appends and returns the new count (0 for a missing job)", async () => {
    const { store, input } = fake({ Attributes: { screenshots: ["a", "b"], updatedAt: AT } }, conditionFailed());
    expect(await store.addScreenshot("J7K2Q9", "jobs/J7K2Q9/b.png", AT)).toBe(2);
    expect(input(0, UpdateCommand)).toEqual({
      TableName: "t-jobs",
      Key: { jobId: "J7K2Q9" },
      UpdateExpression: "SET #screenshots = list_append(if_not_exists(#screenshots, :empty), :keys), #updatedAt = :at",
      ConditionExpression: "attribute_exists(jobId)",
      ExpressionAttributeNames: { "#screenshots": "screenshots", "#updatedAt": "updatedAt" },
      ExpressionAttributeValues: { ":empty": [], ":keys": ["jobs/J7K2Q9/b.png"], ":at": AT },
      ReturnValues: "UPDATED_NEW",
    });
    expect(await store.addScreenshot("J0", "k", AT)).toBe(0);
  });

  it("incrementCounter adds atomically and returns the new value", async () => {
    const { store, input } = fake({ Attributes: { counters: { helpCount: 3 }, updatedAt: AT } });
    expect(await store.incrementCounter("J7K2Q9", "helpCount", AT)).toBe(3);
    expect(input(0, UpdateCommand)).toEqual({
      TableName: "t-jobs",
      Key: { jobId: "J7K2Q9" },
      UpdateExpression: "SET #counters.#c = if_not_exists(#counters.#c, :zero) + :by, #updatedAt = :at",
      ConditionExpression: "attribute_exists(jobId)",
      ExpressionAttributeNames: { "#counters": "counters", "#updatedAt": "updatedAt", "#c": "helpCount" },
      ExpressionAttributeValues: { ":zero": 0, ":by": 1, ":at": AT },
      ReturnValues: "UPDATED_NEW",
    });
  });

  it("incrementCounter passes `by` and throws for a missing job", async () => {
    const { store, input } = fake({ Attributes: { counters: { retryCount: 5 } } }, conditionFailed());
    expect(await store.incrementCounter("J7K2Q9", "retryCount", AT, 5)).toBe(5);
    expect(input(0, UpdateCommand).ExpressionAttributeValues).toMatchObject({ ":by": 5 });
    await expect(store.incrementCounter("J0", "retryCount", AT)).rejects.toThrow("job J0 not found");
  });

  it("markStageSent appends once, guarded by NOT contains", async () => {
    const { store, input } = fake({}, conditionFailed());
    expect(await store.markStageSent("J7K2Q9", "filling", AT)).toBe(true);
    expect(input(0, UpdateCommand)).toEqual({
      TableName: "t-jobs",
      Key: { jobId: "J7K2Q9" },
      UpdateExpression:
        "SET #stagesSent = list_append(if_not_exists(#stagesSent, :empty), :stageList), #lastStageAt = :at, #updatedAt = :at",
      ConditionExpression: "attribute_exists(jobId) AND NOT contains(#stagesSent, :stage)",
      ExpressionAttributeNames: { "#stagesSent": "stagesSent", "#lastStageAt": "lastStageAt", "#updatedAt": "updatedAt" },
      ExpressionAttributeValues: { ":empty": [], ":stageList": ["filling"], ":stage": "filling", ":at": AT },
    });
    expect(await store.markStageSent("J7K2Q9", "filling", AT)).toBe(false);
  });

  it("jobsByStatus queries the byStatus GSI oldest first, paginating up to the limit", async () => {
    const a = job({ jobId: "JA" });
    const b = job({ jobId: "JB" });
    const c = job({ jobId: "JC" });
    const { store, input, sent } = fake(
      { Items: [a], LastEvaluatedKey: { jobId: "JA", status: "QUEUED", createdAt: AT } },
      { Items: [b, c], LastEvaluatedKey: { jobId: "JC" } },
    );
    expect(await store.jobsByStatus("QUEUED", 3)).toEqual([a, b, c]);
    expect(sent).toHaveLength(2);
    expect(input(0, QueryCommand)).toEqual({
      TableName: "t-jobs",
      IndexName: "byStatus",
      KeyConditionExpression: "#status = :status",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: { ":status": "QUEUED" },
      ScanIndexForward: true,
      Limit: 3,
    });
    expect(input(1, QueryCommand)).toMatchObject({
      ExclusiveStartKey: { jobId: "JA", status: "QUEUED", createdAt: AT },
      Limit: 2,
    });
  });

  it("jobsByStatus defaults to 25", async () => {
    const { store, input } = fake({ Items: [] });
    expect(await store.jobsByStatus("RUNNING")).toEqual([]);
    expect(input(0, QueryCommand).Limit).toBe(25);
  });
});

describe("global lock", () => {
  it("getLockHolder reads the lock item", async () => {
    const { store, input } = fake({ Item: { jobId: LOCK_ITEM_ID, activeJobId: "J1" } }, { Item: { activeJobId: null } }, {});
    expect(await store.getLockHolder()).toBe("J1");
    expect(input(0, GetCommand)).toEqual({ TableName: "t-jobs", Key: { jobId: LOCK_ITEM_ID }, ConsistentRead: true });
    expect(await store.getLockHolder()).toBeNull();
    expect(await store.getLockHolder()).toBeNull();
  });

  it("acquireLock takes a free lock and never writes a status", async () => {
    const { store, input } = fake({}, conditionFailed());
    expect(await store.acquireLock("J1", AT)).toBe(true);
    const cmd = input(0, UpdateCommand);
    expect(cmd).toEqual({
      TableName: "t-jobs",
      Key: { jobId: "LOCK#instinct" },
      UpdateExpression: "SET #activeJobId = :jobId, #updatedAt = :at",
      ConditionExpression: "attribute_not_exists(#activeJobId) OR #activeJobId = :null",
      ExpressionAttributeNames: { "#activeJobId": "activeJobId", "#updatedAt": "updatedAt" },
      ExpressionAttributeValues: { ":jobId": "J1", ":at": AT, ":null": null },
    });
    // Keeps the lock item out of the byStatus GSI.
    expect(Object.values(cmd.ExpressionAttributeNames ?? {})).not.toContain("status");
    expect(Object.values(cmd.ExpressionAttributeNames ?? {})).not.toContain("createdAt");
    expect(await store.acquireLock("J2", AT)).toBe(false);
  });

  it("releaseLock frees the lock only for its holder", async () => {
    const { store, input } = fake({}, conditionFailed());
    expect(await store.releaseLock("J1", AT)).toBe(true);
    expect(input(0, UpdateCommand)).toEqual({
      TableName: "t-jobs",
      Key: { jobId: LOCK_ITEM_ID },
      UpdateExpression: "SET #activeJobId = :null, #updatedAt = :at",
      ConditionExpression: "#activeJobId = :jobId",
      ExpressionAttributeNames: { "#activeJobId": "activeJobId", "#updatedAt": "updatedAt" },
      ExpressionAttributeValues: { ":jobId": "J1", ":at": AT, ":null": null },
    });
    expect(await store.releaseLock("J2", AT)).toBe(false);
  });
});

describe("job events", () => {
  const event = { jobId: "J1", sk: "s1", from: "system" as const, kind: "TASK_SENT", text: "{{full_name}}", meta: {} };

  it("putEvent writes the item as is", async () => {
    const { store, input } = fake();
    await store.putEvent(event);
    expect(input(0, PutCommand)).toEqual({ TableName: "t-job-events", Item: event });
  });

  it("listEvents queries ascending after a cursor with the default limit", async () => {
    const { store, input } = fake({ Items: [event] });
    expect(await store.listEvents("J1", { afterSk: "s0" })).toEqual([event]);
    expect(input(0, QueryCommand)).toEqual({
      TableName: "t-job-events",
      KeyConditionExpression: "#pk = :pk AND #sk > :afterSk",
      ExpressionAttributeNames: { "#pk": "jobId", "#sk": "sk" },
      ExpressionAttributeValues: { ":pk": "J1", ":afterSk": "s0" },
      ScanIndexForward: true,
      ConsistentRead: true,
      Limit: 500,
    });
  });
});

describe("idempotency", () => {
  it("claimOnce puts a marker under the DEDUP pseudo job, only if that key has none yet", async () => {
    const { store, input } = fake({}, conditionFailed());
    expect(await store.claimOnce("wa#ABC#0", AT)).toBe(true);
    expect(input(0, PutCommand)).toEqual({
      TableName: "t-job-events",
      Item: { jobId: "DEDUP", sk: "wa#ABC#0", at: AT },
      ConditionExpression: "attribute_not_exists(sk)",
    });
    expect(await store.claimOnce("wa#ABC#0", AT)).toBe(false);
    await expect(fake(throttled()).store.claimOnce("wa#ABC#0", AT)).rejects.toThrow("slow down");
  });
});

describe("guest quotas", () => {
  it("consumeQuota is one conditional ADD on the QUOTA pseudo job: true below the limit, false at it", async () => {
    const { store, input, sent } = fake({}, conditionFailed());
    expect(await store.consumeQuota("2026-11-30#ip#203.0.113.7#messages", 40, AT)).toBe(true);
    expect(input(0, UpdateCommand)).toEqual({
      TableName: "t-job-events",
      Key: { jobId: "QUOTA", sk: "2026-11-30#ip#203.0.113.7#messages" },
      UpdateExpression: "ADD #n :one SET #at = :at",
      ConditionExpression: "attribute_not_exists(#n) OR #n < :limit",
      ExpressionAttributeNames: { "#n": "n", "#at": "at" },
      ExpressionAttributeValues: { ":one": 1, ":at": AT, ":limit": 40 },
    });
    expect(await store.consumeQuota("2026-11-30#ip#203.0.113.7#messages", 40, AT)).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it("a limit of 0 (or less) is never consumed, without a request", async () => {
    const { store, sent } = fake();
    expect(await store.consumeQuota("2026-11-30#all#jobs", 0, AT)).toBe(false);
    expect(await store.consumeQuota("2026-11-30#all#jobs", -1, AT)).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("other errors are thrown, not read as 'over the limit'", async () => {
    await expect(fake(throttled()).store.consumeQuota("k", 3, AT)).rejects.toThrow("slow down");
  });
});

describe("sites", () => {
  const site: SiteEntry = {
    siteId: "elec_x",
    authority: "Provider Y",
    region: { state: "State X", districts: ["A"] },
    task_types: ["COMPLAINT"],
    start_url: "https://example.gov.in/complaint",
    steps: ["Open"],
    required_fields: ["full_name"],
    upload_limits: "",
    notes: "",
    worksFromInstinct: false,
  };

  it("listSites scans every page", async () => {
    const other = { ...site, siteId: "other" };
    const { store, input, sent } = fake({ Items: [site], LastEvaluatedKey: { siteId: "elec_x" } }, { Items: [other] });
    expect(await store.listSites()).toEqual([site, other]);
    expect(sent).toHaveLength(2);
    expect(input(0, ScanCommand)).toEqual({ TableName: "t-sites", ConsistentRead: true });
    expect(input(1, ScanCommand)).toEqual({
      TableName: "t-sites",
      ConsistentRead: true,
      ExclusiveStartKey: { siteId: "elec_x" },
    });
  });

  it("getSite", async () => {
    const { store, input } = fake({});
    expect(await store.getSite("nope")).toBeNull();
    expect(input(0, GetCommand)).toEqual({ TableName: "t-sites", Key: { siteId: "nope" }, ConsistentRead: true });
  });

  it("putSite sets every entry attribute and leaves improvisations alone", async () => {
    const { store, input } = fake();
    await store.putSite(site);
    const cmd = input(0, UpdateCommand);
    expect(cmd.TableName).toBe("t-sites");
    expect(cmd.Key).toEqual({ siteId: "elec_x" });
    expect(cmd.ConditionExpression).toBeUndefined();
    const { siteId: _id, ...attrs } = site;
    const written = Object.fromEntries(
      Object.entries(cmd.ExpressionAttributeNames ?? {}).map(([n, attr]) => [
        attr,
        cmd.ExpressionAttributeValues?.[n.replace("#", ":")],
      ]),
    );
    expect(written).toEqual(attrs);
    expect(cmd.UpdateExpression).not.toContain("if_not_exists");
  });

  it("putSite only seeds improvisations when the site has none", async () => {
    const { store, input } = fake();
    const imp = { at: AT, jobId: "J1", text: "used site search" };
    await store.putSite({ ...site, improvisations: [imp] } as SiteEntry);
    const cmd = input(0, UpdateCommand);
    const n = Object.entries(cmd.ExpressionAttributeNames ?? {}).find(([, a]) => a === "improvisations")?.[0];
    expect(n).toBeDefined();
    expect(cmd.UpdateExpression).toContain(`${n} = if_not_exists(${n}, ${n!.replace("#", ":")})`);
  });

  it("appendImprovisation appends to an existing site and ignores a missing one", async () => {
    const imp = { at: AT, jobId: "J1", text: "closed a popup" };
    const { store, input } = fake({}, conditionFailed());
    await store.appendImprovisation("elec_x", imp);
    expect(input(0, UpdateCommand)).toEqual({
      TableName: "t-sites",
      Key: { siteId: "elec_x" },
      UpdateExpression: "SET #improvisations = list_append(if_not_exists(#improvisations, :empty), :items)",
      ConditionExpression: "attribute_exists(siteId)",
      ExpressionAttributeNames: { "#improvisations": "improvisations" },
      ExpressionAttributeValues: { ":empty": [], ":items": [imp] },
    });
    await expect(store.appendImprovisation("gone", imp)).resolves.toBeUndefined();
    await expect(fake(throttled()).store.appendImprovisation("elec_x", imp)).rejects.toThrow("slow down");
  });
});

describe("default client", () => {
  it("removes undefined values when marshalling", () => {
    const store = new DynamoStore(tables);
    const doc = (store as unknown as { doc: DynamoDBDocumentClient }).doc;
    expect(doc.config.translateConfig?.marshallOptions?.removeUndefinedValues).toBe(true);
  });
});
