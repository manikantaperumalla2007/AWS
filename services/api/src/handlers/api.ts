// api Lambda: wires the AWS adapters into the HTTP app. Built on the first
// request and reused by the container; the API key read is cached for
// 5 minutes inside getSecureParameter.

import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { createApiApp } from "../http/app.js";
import { errorInfo, json } from "../http/io.js";
import {
  createDynamoStore,
  getSecureParameter,
  jsonLogger,
  LambdaProcessInvoker,
  S3Presigner,
  systemClock,
} from "../lib/aws.js";
import { ENV, optionalEnv, requireEnv, SSM_PARAMS } from "../lib/config.js";

type App = ReturnType<typeof createApiApp>;
let app: App | undefined;

function buildApp(): App {
  const apiKeyParam = optionalEnv(ENV.API_KEY_PARAM) ?? SSM_PARAMS.apiKey;
  return createApiApp({
    store: createDynamoStore(),
    invoker: new LambdaProcessInvoker(requireEnv(ENV.PROCESS_FUNCTION_NAME)),
    presigner: new S3Presigner(requireEnv(ENV.SCREENSHOT_BUCKET)),
    getApiKey: () => getSecureParameter(apiKeyParam),
    clock: systemClock,
    log: jsonLogger,
  });
}

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
  try {
    app ??= buildApp();
  } catch (err) {
    // Missing env (a deploy problem): still answer in JSON; the next request retries.
    jsonLogger.error("api setup failed", errorInfo(err));
    return json(500, { error: "internal error" });
  }
  return app(event);
};
