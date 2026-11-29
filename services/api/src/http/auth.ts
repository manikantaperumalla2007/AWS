// Shared API key check (PRD Section 6: one key for the MVP, from SSM).

import { createHash, timingSafeEqual } from "node:crypto";
import type { APIGatewayProxyEventHeaders } from "aws-lambda";

const sha256 = (s: string) => createHash("sha256").update(s.trim(), "utf8").digest();

/**
 * Constant-time comparison. Hashing first gives both sides the same length,
 * so neither the key's length nor a matching prefix shows up in timing.
 */
export function apiKeyMatches(provided: string, expected: string): boolean {
  return timingSafeEqual(sha256(provided), sha256(expected));
}

/** HTTP API v2 lowercases header names; the case-insensitive scan also covers hand-built events. */
export function headerValue(headers: APIGatewayProxyEventHeaders | undefined, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}
