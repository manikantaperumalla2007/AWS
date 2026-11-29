import { INSTINCT_TASK_TEMPLATE_VERBATIM } from "./instinct-task.js";
import { PLANNING_PROMPT_VERBATIM } from "./planning.js";
import { SUPERVISOR_PROMPT_VERBATIM } from "./supervisor.js";
import { WRITING_TO_USER_BLOCK_VERBATIM } from "./writing-to-user.js";

export {
  INSTINCT_TASK_TEMPLATE_VERBATIM,
  PLANNING_PROMPT_VERBATIM,
  SUPERVISOR_PROMPT_VERBATIM,
  WRITING_TO_USER_BLOCK_VERBATIM,
};

const PLANNING_APPEND_MARKER =
  '[APPEND THE "WRITING TO THE USER" BLOCK FROM APPENDIX D — it governs message_to_user]';
const SUPERVISOR_APPEND_MARKER = '[APPEND THE "WRITING TO THE USER" BLOCK FROM APPENDIX D]';

function appendBlock(prompt: string, marker: string): string {
  const parts = prompt.split(marker);
  if (parts.length !== 2) throw new Error(`Prompt must contain the marker exactly once: ${marker}`);
  return parts.join(WRITING_TO_USER_BLOCK_VERBATIM);
}

/** Appendix A with the Appendix D block in place of its marker line. */
export const PLANNING_SYSTEM_PROMPT = appendBlock(PLANNING_PROMPT_VERBATIM, PLANNING_APPEND_MARKER);

/** Appendix C with the Appendix D block in place of its marker line. */
export const SUPERVISOR_SYSTEM_PROMPT = appendBlock(SUPERVISOR_PROMPT_VERBATIM, SUPERVISOR_APPEND_MARKER);

/** The RULES section of Appendix B onward, sent unchanged in every task message. */
export const INSTINCT_TASK_RULES = (() => {
  const i = INSTINCT_TASK_TEMPLATE_VERBATIM.indexOf("\nRULES\n");
  if (i < 0) throw new Error("Appendix B template has no RULES section");
  return INSTINCT_TASK_TEMPLATE_VERBATIM.slice(i + 1);
})();
