// Phase 1: prompts must be copied VERBATIM from PRD.md Appendices A-D, and
// user templates from Appendix E. These tests read PRD.md and compare.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  INSTINCT_TASK_TEMPLATE_VERBATIM,
  PLANNING_PROMPT_VERBATIM,
  PLANNING_SYSTEM_PROMPT,
  SUPERVISOR_PROMPT_VERBATIM,
  SUPERVISOR_SYSTEM_PROMPT,
  WRITING_TO_USER_BLOCK_VERBATIM,
} from "../prompts/index.js";
import { TEMPLATES_EN, TEMPLATES_HINGLISH, USER_TEMPLATE_KEYS } from "../src/templates.js";

const PRD = readFileSync(new URL("../../../PRD.md", import.meta.url), "utf8");

function appendixTextBlock(letter: string): string {
  const start = PRD.indexOf(`## Appendix ${letter} `);
  if (start < 0) throw new Error(`Appendix ${letter} not found in PRD.md`);
  const open = PRD.indexOf("```text\n", start) + "```text\n".length;
  return PRD.slice(open, PRD.indexOf("\n```", open));
}

describe("prompts are verbatim from PRD.md", () => {
  it.each([
    ["A", PLANNING_PROMPT_VERBATIM],
    ["B", INSTINCT_TASK_TEMPLATE_VERBATIM],
    ["C", SUPERVISOR_PROMPT_VERBATIM],
    ["D", WRITING_TO_USER_BLOCK_VERBATIM],
  ])("Appendix %s", (letter, text) => {
    expect(text).toBe(appendixTextBlock(letter));
  });

  it("appends the Appendix D block to the planning prompt in place of its marker", () => {
    expect(PLANNING_SYSTEM_PROMPT).toContain(WRITING_TO_USER_BLOCK_VERBATIM);
    expect(PLANNING_SYSTEM_PROMPT).not.toContain("[APPEND");
    expect(PLANNING_SYSTEM_PROMPT.startsWith("You are the router")).toBe(true);
    expect(PLANNING_SYSTEM_PROMPT).toMatch(/WHEN TO REFUSE[\s\S]*WRITING TO THE USER[\s\S]*OUTPUT\nReturn only valid JSON/);
  });

  it("appends the Appendix D block to the supervisor prompt in place of its marker", () => {
    expect(SUPERVISOR_SYSTEM_PROMPT).toContain(WRITING_TO_USER_BLOCK_VERBATIM);
    expect(SUPERVISOR_SYSTEM_PROMPT).not.toContain("[APPEND");
    expect(SUPERVISOR_SYSTEM_PROMPT).toMatch(/RULES[\s\S]*WRITING TO THE USER[\s\S]*OUTPUT \(JSON only\)/);
  });
});

describe("user templates are verbatim from PRD.md Appendix E", () => {
  const section = PRD.slice(PRD.indexOf("## Appendix E"));
  const rows = new Map<string, [string, string]>();
  for (const line of section.split("\n")) {
    const m = /^\| `([\w.]+)` \| (.*) \| (.*) \|$/.exec(line);
    if (m) rows.set(m[1]!, [m[2]!, m[3]!]);
  }

  it("covers every key in the table", () => {
    expect([...rows.keys()].sort()).toEqual([...USER_TEMPLATE_KEYS].sort());
  });

  it.each(USER_TEMPLATE_KEYS.map((k) => [k]))("%s", (key) => {
    const [en, hinglish] = rows.get(key)!;
    expect(TEMPLATES_EN[key]).toBe(en);
    expect(TEMPLATES_HINGLISH[key]).toBe(hinglish);
  });
});
