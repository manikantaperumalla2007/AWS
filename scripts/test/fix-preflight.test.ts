// Regression test for review finding aws-1: preflight.sh did not notice that the
// deployed stack had no /govagent/gemini-api-key (every planning call failed).
// Runs the real script against a fake `aws` on PATH: no AWS calls are made.

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PREFLIGHT = fileURLToPath(new URL("../preflight.sh", import.meta.url));
const SECRET = "fake-secret-value-7f3a";

/** Answers each call from FAKE_* env vars and logs its arguments. Returns a secret if anyone fetches one. */
const FAKE_AWS = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_AWS_LOG"
case "$*" in
  --version) echo "aws-cli/1.46.3 Python/3.12";;
  "sts get-caller-identity"*) echo '{"Account":"123456789012","Arn":"arn:aws:iam::123456789012:user/tester"}';;
  *"cloudformation describe-stacks"*)
    if [ -n "$FAKE_STACK_STATUS" ]; then echo "$FAKE_STACK_STATUS"; else echo "Stack with id GovAgentStack does not exist" >&2; exit 255; fi;;
  *"ssm get-parameter"*"--name /cdk-bootstrap/"*) echo 33;;
  *"ssm get-parameter"*"--name /govagent/router-provider"*) echo "$FAKE_ROUTER_PROVIDER";;
  *"ssm get-parameter"*"--name /govagent/router-model-id"*) echo "$FAKE_ROUTER_MODEL_ID";;
  *"ssm get-parameter"*"key"*) echo "${SECRET}";;
  *"ssm describe-parameters"*"Values=/govagent/api-key"*) echo "$FAKE_API_KEY_TYPE";;
  *"ssm describe-parameters"*"Values=/govagent/gemini-api-key"*) echo "$FAKE_GEMINI_KEY_TYPE";;
  *"budgets describe-budgets"*) echo None;;
  *) echo "not available in this test" >&2; exit 1;;
esac
`;

interface Fake {
  stack?: string;
  provider?: string;
  apiKey?: string;
  geminiKey?: string;
}

async function preflight(fake: Fake): Promise<{ out: string; calls: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "preflight-"));
  await writeFile(join(dir, "aws"), FAKE_AWS, { mode: 0o755 });
  const log = join(dir, "calls.log");
  await writeFile(log, "");
  const res = spawnSync("bash", [PREFLIGHT], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      PATH: `${dir}:${process.env["PATH"] ?? ""}`,
      AWS_DEFAULT_REGION: "ap-south-1",
      FAKE_AWS_LOG: log,
      FAKE_STACK_STATUS: fake.stack ?? "",
      FAKE_ROUTER_PROVIDER: fake.provider ?? "gemini",
      FAKE_ROUTER_MODEL_ID: fake.provider === "bedrock" ? "in.anthropic.claude-sonnet-5" : "gemini-3.8-flash",
      FAKE_API_KEY_TYPE: fake.apiKey ?? "None",
      FAKE_GEMINI_KEY_TYPE: fake.geminiKey ?? "None",
    },
  });
  return { out: `${res.stdout}${res.stderr}`, calls: (await readFile(log, "utf8")).split("\n").filter(Boolean) };
}

describe("preflight.sh deployment checks (aws-1)", () => {
  it("flags the missing Gemini key on a deployed stack and prints the router settings", async () => {
    const { out } = await preflight({ stack: "CREATE_COMPLETE", apiKey: "SecureString" });
    expect(out).toContain("[ok]   GovAgentStack CREATE_COMPLETE");
    expect(out).toContain("[ok]   ROUTER_PROVIDER=gemini ROUTER_MODEL_ID=gemini-3.8-flash");
    expect(out).toContain("[ok]   /govagent/api-key exists (SecureString)");
    expect(out).toMatch(/\[FAIL\] \/govagent\/gemini-api-key missing: every planning call fails without it/);
  });

  it("passes when both SecureStrings exist", async () => {
    const { out } = await preflight({ stack: "UPDATE_COMPLETE", apiKey: "SecureString", geminiKey: "SecureString" });
    expect(out).toContain("[ok]   /govagent/gemini-api-key exists (SecureString)");
    expect(out).not.toMatch(/\[FAIL\] (GovAgentStack|\/govagent)/);
  });

  it("flags a missing stack and a missing API key", async () => {
    const { out } = await preflight({});
    expect(out).toContain("[FAIL] GovAgentStack not found");
    expect(out).toContain("[FAIL] /govagent/api-key missing: npm run create-api-key");
  });

  it("only warns about the Gemini key while the router runs on Bedrock, and about a plain String key", async () => {
    const { out } = await preflight({ stack: "CREATE_COMPLETE", provider: "bedrock", apiKey: "String" });
    expect(out).toContain("ROUTER_PROVIDER=bedrock ROUTER_MODEL_ID=in.anthropic.claude-sonnet-5");
    expect(out).toContain("[warn] /govagent/gemini-api-key missing: not needed while ROUTER_PROVIDER=bedrock");
    expect(out).toContain("[warn] /govagent/api-key is a String parameter, expected SecureString");
  });

  it("never reads a secret value and stays read-only", async () => {
    const { out, calls } = await preflight({ stack: "CREATE_COMPLETE", apiKey: "SecureString", geminiKey: "SecureString" });
    expect(out).not.toContain(SECRET);
    expect(calls.some((c) => c.includes("describe-parameters") && c.includes("/govagent/gemini-api-key"))).toBe(true);
    for (const call of calls) {
      expect(call).not.toContain("--with-decryption");
      expect(call).not.toMatch(/get-parameter .*api-key/);
      expect(call).not.toMatch(/\b(put|create|delete|update|send)-[a-z-]+/);
    }
  });
});
