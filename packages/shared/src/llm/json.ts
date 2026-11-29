// Phase 1: call the LLM, strip code fences, zod-validate, and retry ONCE with
// "Your last output was invalid JSON: <error>. Return only valid JSON."

import { z } from "zod";
import { LLM_DEFAULTS } from "../constants.js";
import { extractFirstJsonObject } from "../parser.js";
import { isTruncated, type LlmClient, type LlmMessage, type LlmUsage } from "./client.js";

export function stripCodeFences(text: string): string {
  const t = text.trim();
  const fenced = /^```[\w-]*[ \t]*\r?\n?([\s\S]*?)\r?\n?```\s*$/.exec(t);
  return (fenced ? fenced[1]! : t).trim();
}

type Parsed<T> = { ok: true; data: T } | { ok: false; error: string };

/** Parses LLM text as JSON and validates it. Falls back to the first {...} if there's text around it. */
export function parseJsonOutput<S extends z.ZodType>(text: string, schema: S): Parsed<z.output<S>> {
  const body = stripCodeFences(text);
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (first) {
    const inner = extractFirstJsonObject(body);
    try {
      if (inner === null) throw first;
      value = JSON.parse(inner);
    } catch {
      return { ok: false, error: (first as Error).message };
    }
  }
  const result = schema.safeParse(value);
  if (!result.success) return { ok: false, error: z.prettifyError(result.error).replace(/\s*\n\s*/g, " ").trim() };
  return { ok: true, data: result.data };
}

export interface JsonCallResult<T> {
  data: T;
  /** 1, or 2 if the retry was needed. */
  attempts: number;
  /** Raw model output of each attempt, for the job log. */
  raw: string[];
  usage: LlmUsage[];
}

export class LlmJsonError extends Error {
  constructor(
    message: string,
    readonly raw: string[],
  ) {
    super(message);
    this.name = "LlmJsonError";
  }
}

export const RETRY_INSTRUCTION = (error: string) =>
  `Your last output was invalid JSON: ${error}. Return only valid JSON.`;

export async function callJson<S extends z.ZodType>(
  client: LlmClient,
  args: { system: string; input: string; schema: S; temperature?: number; maxTokens?: number },
): Promise<JsonCallResult<z.output<S>>> {
  const messages: LlmMessage[] = [{ role: "user", text: args.input }];
  const raw: string[] = [];
  const usage: LlmUsage[] = [];
  let lastError = "";

  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await client.complete({
      system: args.system,
      messages,
      temperature: args.temperature ?? LLM_DEFAULTS.temperature,
      maxTokens: args.maxTokens ?? LLM_DEFAULTS.maxTokens,
      json: true,
    });
    raw.push(res.text);
    if (res.usage) usage.push(res.usage);

    const parsed = parseJsonOutput(res.text, args.schema);
    if (parsed.ok) return { data: parsed.data, attempts: attempt, raw, usage };

    lastError = isTruncated(res.stopReason)
      ? `output was cut off at the token limit (${parsed.error})`
      : parsed.error;
    lastError = lastError.slice(0, 1000);
    // Providers reject empty message text, so stand in for an empty reply.
    messages.push(
      { role: "assistant", text: res.text.trim() === "" ? "(empty output)" : res.text },
      { role: "user", text: RETRY_INSTRUCTION(lastError) },
    );
  }
  throw new LlmJsonError(`LLM returned invalid JSON twice: ${lastError}`, raw);
}
