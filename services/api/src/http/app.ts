// HTTP API (PRD Section 6) as one function for the api Lambda. API Gateway
// matches the route; this decides who is calling (owner with the shared API
// key, or a guest without one: docs/GUEST-MODE.md), dispatches on
// event.routeKey and turns every outcome into a JSON response. Logs carry the
// route, status and error names only: never bodies, headers, the key or the IP.

import { randomUUID } from "node:crypto";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { ConflictError, type Clock, type Logger, type Presigner, type ProcessInvoker, type Store } from "../lib/ports.js";
import { apiKeyMatches, headerValue } from "./auth.js";
import { createConversation, listMessages, postMessage } from "./conversations.js";
import { guestIp } from "../lib/guest.js";
import { errorInfo, HttpError, json, type ApiResult } from "./io.js";
import { getJob, listJobEvents } from "./jobs.js";
import { createUser, updateProfile } from "./users.js";

export interface ApiDeps {
  store: Store;
  invoker: ProcessInvoker;
  presigner: Presigner;
  /** The expected x-api-key value (SSM SecureString); callers cache it. */
  getApiKey: () => Promise<string>;
  clock: Clock;
  log: Logger;
  /** Id for new users and conversations. Default: crypto.randomUUID. */
  newId?: () => string;
}

export type RouteDeps = ApiDeps & { newId: () => string };

/**
 * Who sent the request. owner: a valid x-api-key, full access. guest: no key (or an
 * empty one), limited to guest records and the guest quotas; `ip` is API Gateway's
 * sourceIp, for quota keys only.
 */
export type Caller = { kind: "owner" } | { kind: "guest"; ip: string };

export type RouteHandler = (event: APIGatewayProxyEventV2, deps: RouteDeps, caller: Caller) => Promise<ApiResult>;

/** Exactly the routes the CDK stack defines. */
const ROUTES: ReadonlyMap<string, RouteHandler> = new Map([
  ["POST /users", createUser],
  ["PUT /users/{userId}/profile", updateProfile],
  ["POST /conversations", createConversation],
  ["POST /conversations/{id}/messages", postMessage],
  ["GET /conversations/{id}/messages", listMessages],
  ["GET /jobs/{jobId}", getJob],
  ["GET /jobs/{jobId}/events", listJobEvents],
]);

const unauthorized = () => new HttpError(401, { error: "unauthorized" });
const INTERNAL = { error: "internal error" };

export function createApiApp(deps: ApiDeps): (event: APIGatewayProxyEventV2) => Promise<ApiResult> {
  const routeDeps: RouteDeps = { ...deps, newId: deps.newId ?? randomUUID };
  return async (event) => {
    const started = performance.now();
    const { result, caller } = await respond(event, routeDeps);
    deps.log.info("api request", {
      routeKey: event.routeKey,
      status: result.statusCode,
      ms: Math.round(performance.now() - started),
      requestId: event.requestContext?.requestId,
      ...(caller?.kind === "guest" ? { guest: true } : {}),
    });
    return result;
  };
}

async function respond(
  event: APIGatewayProxyEventV2,
  deps: RouteDeps,
): Promise<{ result: ApiResult; caller: Caller | null }> {
  let caller: Caller | null = null;
  try {
    // Auth comes first, so a wrong key can't probe which routes exist.
    caller = await authorize(event, deps);
    const route = ROUTES.get(event.routeKey);
    if (!route) return { result: json(404, { error: "not found" }), caller };
    return { result: await route(event, deps, caller), caller };
  } catch (err) {
    return { result: errorResult(err, event, deps), caller };
  }
}

function errorResult(err: unknown, event: APIGatewayProxyEventV2, deps: RouteDeps): ApiResult {
  if (err instanceof HttpError) return json(err.status, err.body);
  if (err instanceof ConflictError) return json(409, { error: "already exists" });
  deps.log.error("api request failed", { routeKey: event.routeKey, ...errorInfo(err) });
  return json(500, INTERNAL);
}

async function authorize(event: APIGatewayProxyEventV2, deps: RouteDeps): Promise<Caller> {
  const provided = headerValue(event.headers, "x-api-key");
  // No key at all is the public guest mode. The IP is API Gateway's, not a header the client sets.
  if (!provided?.trim()) return { kind: "guest", ip: guestIp(event.requestContext?.http?.sourceIp) };
  let expected: string;
  try {
    expected = await deps.getApiKey();
  } catch (err) {
    deps.log.error("api key unavailable", errorInfo(err));
    throw new HttpError(500, INTERNAL);
  }
  // An empty stored key would otherwise match an empty header: treat it as misconfiguration.
  if (!expected.trim()) {
    deps.log.error("api key is empty");
    throw new HttpError(500, INTERNAL);
  }
  // A wrong key is an error, never a silent downgrade to guest: an owner's typo must show.
  if (!apiKeyMatches(provided, expected)) throw unauthorized();
  return { kind: "owner" };
}
