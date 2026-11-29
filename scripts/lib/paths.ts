// Fixed locations the dev scripts read and write. Scripts run from anywhere
// (npm run, tsx), so paths are anchored to the repo root, not the cwd.

import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Dummy profile and optional GOVAGENT_* overrides (gitignored, see .env.local.example). */
export const LOCAL_ENV_FILE = `${REPO_ROOT}.env.local`;

/** chat.ts remembers its user and conversation here (must stay out of git). */
export const SESSION_FILE = `${REPO_ROOT}.govagent-session.json`;

/** Site registry seed (PRD Section 4). */
export const SITES_FILE = `${REPO_ROOT}data/sites.json`;
