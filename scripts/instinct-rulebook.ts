// Writes docs/instinct-rulebook.md from INSTINCT_RULEBOOK (packages/shared/src/instinct-message.ts).
// Run after changing the rulebook: npm run instinct-rulebook. A test checks the two match.
import { writeFileSync } from "node:fs";
import { INSTINCT_RULEBOOK } from "@govagent/shared";

const doc = `# Rulebook for Instinct (send once, from the linked WhatsApp account)

Send everything inside the box below to Instinct as one message, from the phone whose WhatsApp is linked to the bridge, before the next job. Instinct should answer "STATUS: Rulebook saved." Send it again if Instinct ever seems to have forgotten the rules (for example after a long pause, or if it answers questions outside a job).

Why: every task message used to repeat these rules (about 2,000 characters). Now each task carries only the task and a one-line reminder, and the guardrails stop Instinct, which is a general personal assistant, from doing anything in this chat except the current job.

Generated from \`INSTINCT_RULEBOOK\` in \`packages/shared/src/instinct-message.ts\` by \`npm run instinct-rulebook\`; do not edit by hand.

\`\`\`text
${INSTINCT_RULEBOOK}
\`\`\`
`;
writeFileSync(new URL("../docs/instinct-rulebook.md", import.meta.url), doc);
console.log("wrote docs/instinct-rulebook.md");
