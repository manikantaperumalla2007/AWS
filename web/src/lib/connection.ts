// Who this browser talks to the backend as (docs/GUEST-MODE.md):
// - owner: the live API with the owner's key (pasted in Settings, or web/.env.local);
// - guest: the live API with no key at all: the public version (limited: no vault IDs, password logins or uploads);
// - demo:  the scripted offline backend, which never reaches AWS.
// Kept free of React so the rules can be tested on their own.

export const DEFAULT_API_URL = "https://exkm5xcvge.execute-api.ap-south-1.amazonaws.com";

export interface Connection {
  mode: "live" | "demo";
  apiUrl: string;
  /** Empty for a guest: the request then carries no x-api-key header at all. */
  apiKey: string;
}

export type Access = "owner" | "guest" | "demo";

export function accessOf(c: Connection): Access {
  if (c.mode === "demo") return "demo";
  return c.apiKey.trim() ? "owner" : "guest";
}

export function guestConnection(envUrl?: string): Connection {
  return { mode: "live", apiUrl: envUrl?.trim() || DEFAULT_API_URL, apiKey: "" };
}

export function demoConnection(): Connection {
  return { mode: "demo", apiUrl: "", apiKey: "" };
}

/** localStorage may hold anything (older builds, hand edits): accept only a well-formed record. */
function valid(x: unknown): x is Connection {
  if (!x || typeof x !== "object") return false;
  const c = x as Record<string, unknown>;
  return (c.mode === "live" || c.mode === "demo") && typeof c.apiUrl === "string" && typeof c.apiKey === "string";
}

/**
 * The connection to open with. A deliberate choice saved in this browser (the
 * offline demo, or "Use the public version") wins. Otherwise a key from
 * web/.env.local wins over a key saved earlier (so a rotated key needs no
 * re-pasting), then a saved owner key. With no key anywhere, the app is a live
 * guest: there is no connect screen.
 */
export function pickConnection(saved: unknown, env: { url?: string; key?: string }): Connection {
  const s = valid(saved) ? saved : null;
  if (s?.mode === "demo") return demoConnection();
  if (s && !s.apiKey.trim()) return guestConnection(env.url);
  const envKey = env.key?.trim();
  if (envKey) return { mode: "live", apiUrl: env.url?.trim() || DEFAULT_API_URL, apiKey: envKey };
  if (s) return { mode: "live", apiUrl: s.apiUrl.trim() || env.url?.trim() || DEFAULT_API_URL, apiKey: s.apiKey.trim() };
  return guestConnection(env.url);
}

/**
 * Where this browser keeps the user id, chats and receipts for a connection.
 * Guests get their own shelf: a guest must never pick up the owner's user or
 * conversation ids (the server would refuse them anyway), and switching back
 * to owner access finds the owner's chats where they were.
 */
export function storagePrefix(c: Connection): string {
  const a = accessOf(c);
  return a === "guest" ? "saathi.guest." : a === "demo" ? "saathi.demo." : "saathi.live.";
}
