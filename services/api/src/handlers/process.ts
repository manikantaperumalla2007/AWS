// process Lambda: invoked asynchronously by the api Lambda after it saved a
// user message. Planning, job start and replies to pending questions all
// happen in the engine.

import { ProcessEventSchema } from "@govagent/shared";
import { handleUserMessage } from "../engine/index.js";
import { createEngineDeps, jsonLogger } from "../lib/aws.js";
import type { EngineDeps } from "../lib/ports.js";

let deps: EngineDeps | undefined; // created once per container, on first use

export const handler = async (event: unknown): Promise<void> => {
  const parsed = ProcessEventSchema.safeParse(event);
  if (!parsed.success) {
    // A malformed event never becomes valid: drop it rather than have Lambda retry it.
    // Log where validation failed, never the input values.
    const issues = parsed.error.issues.map((i) => `${i.path.map(String).join(".")}: ${i.code}`);
    jsonLogger.warn("process: invalid event", { issues });
    return;
  }
  await handleUserMessage((deps ??= createEngineDeps()), parsed.data);
};
