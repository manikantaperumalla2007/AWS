// POST /conversations, POST and GET /conversations/{id}/messages.
// Posting only saves the message and hands it to the process Lambda
// asynchronously, so it answers well within the ~1 s budget (Section 6).
// Guests may use only guest users and conversations; what they create is
// quota-limited, and the quota is taken before anything is saved or invoked.

import { CreateConversationBodySchema, newSortKey, PostMessageBodySchema } from "@govagent/shared";
import type { CreateConversationResponse, ListMessagesResponse, PostMessageResponse } from "../lib/api-types.js";
import type { RouteHandler } from "./app.js";
import { guestMark, mayUse, takeGuestQuota } from "./guest.js";
import { afterParam, errorInfo, json, notFound, pathParam, readJsonBody, UUID_PATTERN, validate } from "./io.js";
import { toApiMessage } from "./views.js";

const MESSAGE_PAGE_SIZE = 100;

export const createConversation: RouteHandler = async (event, deps, caller) => {
  const { userId } = validate(CreateConversationBodySchema, readJsonBody(event));
  if (!mayUse(caller, await deps.store.getUser(userId))) throw notFound("user");
  await takeGuestQuota(deps, caller, "conversations");
  const at = deps.clock.now().toISOString();
  const conversationId = deps.newId();
  await deps.store.putConversation({
    conversationId,
    userId,
    language: null,
    activeJobId: null,
    contextStartSk: null,
    createdAt: at,
    updatedAt: at,
    ...guestMark(caller),
  });
  const body: CreateConversationResponse = { conversationId };
  return json(201, body);
};

export const postMessage: RouteHandler = async (event, deps, caller) => {
  const conversationId = pathParam(event, "id", UUID_PATTERN, "conversation");
  const { text } = validate(PostMessageBodySchema, readJsonBody(event));
  const conversation = await deps.store.getConversation(conversationId);
  if (!conversation || !mayUse(caller, conversation)) throw notFound("conversation");
  await takeGuestQuota(deps, caller, "messages");

  const now = deps.clock.now();
  const sk = newSortKey(now);
  await deps.store.putMessage({
    conversationId,
    sk,
    role: "user",
    text,
    attachments: [],
    jobId: conversation.activeJobId,
  });
  await deps.store.touchConversation(conversationId, now.toISOString());

  try {
    // The guest's IP lets the engine count its per-IP job quota; owners' events stay as they were.
    await deps.invoker.invoke({ conversationId, messageSk: sk, ...(caller.kind === "guest" ? { guestIp: caller.ip } : {}) });
  } catch (err) {
    // The message stays saved; only ids go to the log, never its text.
    deps.log.error("process invoke failed", { conversationId, messageSk: sk, ...errorInfo(err) });
    return json(502, { error: "saved but could not start processing" });
  }
  const body: PostMessageResponse = { accepted: true, sk };
  return json(202, body);
};

export const listMessages: RouteHandler = async (event, deps, caller) => {
  const conversationId = pathParam(event, "id", UUID_PATTERN, "conversation");
  const after = afterParam(event);
  if (!mayUse(caller, await deps.store.getConversation(conversationId))) throw notFound("conversation");

  const records = await deps.store.listMessages(conversationId, { afterSk: after, limit: MESSAGE_PAGE_SIZE });
  const body: ListMessagesResponse = {
    messages: await Promise.all(records.map((m) => toApiMessage(m, deps.presigner))),
    cursor: records.at(-1)?.sk ?? after ?? null,
  };
  return json(200, body);
};
