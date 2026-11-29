// HTTP API (PRD Section 6) as one function for the api Lambda. API Gateway
// matches the route; this checks the shared API key, dispatches on
// event.routeKey and turns every outcome into a JSON response. Logs carry the
// route, status and error names only: never bodies, headers or the key.

import { randomUUID } from "node:crypto";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { ConflictError, type Clock, type Logger, type Presigner, type ProcessInvoker, type Store } from "../lib/ports.js";
import { apiKeyMatches, headerValue } from "./auth.js";
import { createConversation, listMessages, postMessage } from "./conversations.js";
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
export type RouteHandler = (event: APIGatewayProxyEventV2, deps: RouteDeps) => Promise<ApiResult>;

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
    const result = await respond(event, routeDeps);
    deps.log.info("api request", {
      routeKey: event.routeKey,
      status: result.statusCode,
      ms: Math.round(performance.now() - started),
      requestId: event.requestContext?.requestId,
    });
    return result;
  };
}

async function respond(event: APIGatewayProxyEventV2, deps: RouteDeps): Promise<ApiResult> {
  try {
    // Auth comes first, so callers without the key can't probe which routes exist.
    await authorize(event, deps);
    const route = ROUTES.get(event.routeKey);
    if (!route) return json(404, { error: "not found" });
    return await route(event, deps);
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, err.body);
    if (err instanceof ConflictError) return json(409, { error: "already exists" });
    deps.log.error("api request failed", { routeKey: event.routeKey, ...errorInfo(err) });
    return json(500, INTERNAL);
  }
}

async function authorize(event: APIGatewayProxyEventV2, deps: RouteDeps): Promise<void> {
  const provided = headerValue(event.headers, "x-api-key");
  if (!provided?.trim()) throw unauthorized();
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
  if (!apiKeyMatches(provided, expected)) throw unauthorized();
}
