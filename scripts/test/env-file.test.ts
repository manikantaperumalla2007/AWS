import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyGovagentEnv, parseEnvFile, profileFromEnv, readEnvFile } from "../lib/env-file.js";

describe("parseEnvFile", () => {
  it("reads plain, quoted and exported values and skips comments and blank lines", () => {
    const text = [
      "# comment",
      "",
      "PLAIN=hello",
      "  SPACED  =  padded value  ",
      'DOUBLE="Test User"',
      "SINGLE='it''s'",
      "export EXPORTED=yes",
      "EMPTY=",
    ].join("\n");
    expect(() => parseEnvFile(text)).toThrow(/line 6: unexpected text after closing quote/);
    const ok = text.replace("SINGLE='it''s'", "SINGLE='a \\n b'");
    expect(parseEnvFile(ok)).toEqual({
      PLAIN: "hello",
      SPACED: "padded value",
      DOUBLE: "Test User",
      SINGLE: "a \\n b",
      EXPORTED: "yes",
      EMPTY: "",
    });
  });

  it("handles escapes in double quotes, inline comments, '=' and '#' inside values, CRLF and duplicates", () => {
    const text = 'A="line1\\nline2 \\"q\\" \\\\"\r\nB=value # comment\r\nC=a#b\r\nD=x=y\r\nE="keep # this" # but not this\r\nB=override\r\n';
    expect(parseEnvFile(text)).toEqual({
      A: 'line1\nline2 "q" \\',
      B: "override",
      C: "a#b",
      D: "x=y",
      E: "keep # this",
    });
  });

  it("fails loudly with the line number on malformed lines", () => {
    expect(() => parseEnvFile("OK=1\nnot a pair", "f.env")).toThrow("f.env line 2: expected KEY=value");
    expect(() => parseEnvFile("1BAD=x")).toThrow(/line 1: expected KEY=value/);
    expect(() => parseEnvFile('A="unterminated')).toThrow(/line 1: missing closing "/);
    expect(() => parseEnvFile("=value")).toThrow(/expected KEY=value/);
  });
});

describe("readEnvFile", () => {
  it("returns null for a missing file and parses an existing one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "envfile-"));
    expect(await readEnvFile(join(dir, "missing.env"))).toBeNull();
    await writeFile(join(dir, "a.env"), "PROFILE_FULL_NAME=Test\n");
    expect(await readEnvFile(join(dir, "a.env"))).toEqual({ PROFILE_FULL_NAME: "Test" });
  });
});

describe("profileFromEnv", () => {
  it("maps PROFILE_<NAME> to lowercased field names and drops empty values", () => {
    const out = profileFromEnv({
      PROFILE_FULL_NAME: " Test User ",
      PROFILE_CONSUMER_NUMBER: "0000123456",
      PROFILE_EMAIL: "",
      OTHER: "x",
      GOVAGENT_API_URL: "https://example.com",
    });
    expect(out.profile).toEqual({ full_name: "Test User", consumer_number: "0000123456" });
    expect(out.vaultOnly).toEqual([]);
    expect(out.invalid).toEqual([]);
  });

  it("refuses vault-only ID fields and invalid names", () => {
    const out = profileFromEnv({ PROFILE_AADHAAR: "1", PROFILE_PAN_NUMBER: "2", PROFILE_9LIVES: "3", PROFILE_CITY: "X" });
    expect(out.profile).toEqual({ city: "X" });
    expect(out.vaultOnly.sort()).toEqual(["PROFILE_AADHAAR", "PROFILE_PAN_NUMBER"]);
    expect(out.invalid).toEqual(["PROFILE_9LIVES"]);
  });
});

describe("applyGovagentEnv", () => {
  it("copies only GOVAGENT_* variables and never overrides the real environment", () => {
    const env: NodeJS.ProcessEnv = { GOVAGENT_API_KEY: "from-env" };
    applyGovagentEnv({ GOVAGENT_API_KEY: "from-file", GOVAGENT_API_URL: "https://x", PROFILE_CITY: "X", GOVAGENT_EMPTY: "" }, env);
    expect(env).toEqual({ GOVAGENT_API_KEY: "from-env", GOVAGENT_API_URL: "https://x" });
  });
});
