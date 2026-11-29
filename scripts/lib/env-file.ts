// .env.local parsing without a dotenv dependency. Supports what a hand-written
// dev file needs: comments, blank lines, "export KEY=", single quotes
// (literal), double quotes (with \n \t \" \\ escapes) and inline " # comments"
// after unquoted values. Anything else is an error with its line number, so a
// typo in the profile fails loudly instead of silently dropping a field.

import { readFile } from "node:fs/promises";
import { PROFILE_FIELD_NAME, isVaultOnlyField, normalizeFieldName } from "@govagent/shared";
import { LOCAL_ENV_FILE } from "./paths.js";

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };

function parseValue(raw: string, where: string): string {
  const v = raw.trim();
  const quote = v[0];
  if (quote === '"' || quote === "'") {
    let out = "";
    for (let i = 1; i < v.length; i++) {
      const c = v[i]!;
      if (c === quote) {
        const rest = v.slice(i + 1).trim();
        if (rest !== "" && !rest.startsWith("#")) throw new Error(`${where}: unexpected text after closing quote`);
        return out;
      }
      if (quote === '"' && c === "\\" && i + 1 < v.length) {
        const next = v[++i]!;
        out += ESCAPES[next] ?? `\\${next}`;
      } else {
        out += c;
      }
    }
    throw new Error(`${where}: missing closing ${quote}`);
  }
  // Unquoted: a "#" after whitespace starts a comment ("a#b" stays as is).
  return v.replace(/\s+#.*$/, "").trim();
}

export function parseEnvFile(text: string, source = ".env"): Record<string, string> {
  const vars: Record<string, string> = {};
  text.split(/\r?\n/).forEach((line, i) => {
    const where = `${source} line ${i + 1}`;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return;
    const body = trimmed.replace(/^export\s+/, "");
    const eq = body.indexOf("=");
    const key = eq < 0 ? "" : body.slice(0, eq).trim();
    if (!KEY.test(key)) throw new Error(`${where}: expected KEY=value`);
    vars[key] = parseValue(body.slice(eq + 1), where);
  });
  return vars;
}

/** Reads and parses an env file; null when it doesn't exist. */
export async function readEnvFile(path: string): Promise<Record<string, string> | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  return parseEnvFile(text, path);
}

export interface EnvProfile {
  /** PROFILE_FULL_NAME=x -> { full_name: "x" }. Empty values are left out. */
  profile: Record<string, string>;
  /** Variables left out because they name a vault-only ID field (never stored, PRD Section 7). */
  vaultOnly: string[];
  /** Variables left out because the name isn't a valid profile field name. */
  invalid: string[];
}

export function profileFromEnv(vars: Record<string, string>): EnvProfile {
  const out: EnvProfile = { profile: {}, vaultOnly: [], invalid: [] };
  for (const [key, value] of Object.entries(vars)) {
    if (!key.startsWith("PROFILE_")) continue;
    const field = normalizeFieldName(key.slice("PROFILE_".length));
    if (isVaultOnlyField(field)) out.vaultOnly.push(key);
    else if (!PROFILE_FIELD_NAME.test(field)) out.invalid.push(key);
    else if (value.trim() !== "") out.profile[field] = value.trim();
  }
  return out;
}

/**
 * Copies GOVAGENT_* variables (API URL, API key, stack output overrides) from
 * the file into the environment. Real environment variables win.
 */
export function applyGovagentEnv(vars: Record<string, string>, env: NodeJS.ProcessEnv = process.env): void {
  for (const [key, value] of Object.entries(vars)) {
    if (key.startsWith("GOVAGENT_") && env[key] === undefined && value !== "") env[key] = value;
  }
}

/** Reads an env file (default .env.local) if present and applies its GOVAGENT_* overrides. Returns all its variables. */
export async function loadLocalEnv(path: string = LOCAL_ENV_FILE): Promise<Record<string, string> | null> {
  const vars = await readEnvFile(path);
  if (vars) applyGovagentEnv(vars);
  return vars;
}
