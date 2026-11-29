// sweeper Lambda: EventBridge schedule, every minute. Timeouts, delayed
// verification, the "slow" stage and starting queued jobs live in the engine.

import type { ScheduledEvent } from "aws-lambda";
import { sweep } from "../engine/index.js";
import { createEngineDeps } from "../lib/aws.js";
import type { EngineDeps } from "../lib/ports.js";

let deps: EngineDeps | undefined; // created once per container, on first use

export const handler = async (_event: ScheduledEvent): Promise<void> => {
  await sweep((deps ??= createEngineDeps()));
};
