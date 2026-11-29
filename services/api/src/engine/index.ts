// Job engine (docs/ENGINE.md). One entry point per Lambda; all I/O goes
// through EngineDeps (src/lib/ports.ts).

export { handleUserMessage } from "./process.js";
export { handleInstinctMessage } from "./inbound.js";
export { sweep } from "./sweeper.js";
