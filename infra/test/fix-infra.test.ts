// Regression tests for review findings sec-6 (bridge role could read every SecureString
// through AmazonSSMManagedInstanceCore) and aws-3 / conc-10 (Lambda timeouts shorter
// than the LLM budget; inbound queue visibility).

import { readFileSync } from "node:fs";
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { configFromContext, GovAgentStack } from "../lib/govagent-stack.js";

const CDK_JSON = JSON.parse(readFileSync(new URL("../cdk.json", import.meta.url), "utf8")) as { context: Record<string, unknown> };

interface Statement {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
}
interface Resource {
  Properties?: Record<string, unknown>;
}

const asList = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

/**
 * AmazonSSMManagedInstanceCore v2 (aws iam get-policy-version, 2026-11-29) without
 * ssm:GetParameter and ssm:GetParameters.
 */
const SSM_AGENT_ACTIONS = [
  "ssm:DescribeAssociation",
  "ssm:GetDeployablePatchSnapshotForInstance",
  "ssm:GetDocument",
  "ssm:DescribeDocument",
  "ssm:GetManifest",
  "ssm:ListAssociations",
  "ssm:ListInstanceAssociations",
  "ssm:PutInventory",
  "ssm:PutComplianceItems",
  "ssm:PutConfigurePackageResult",
  "ssm:UpdateAssociationStatus",
  "ssm:UpdateInstanceAssociationStatus",
  "ssm:UpdateInstanceInformation",
  "ssmmessages:CreateControlChannel",
  "ssmmessages:CreateDataChannel",
  "ssmmessages:OpenControlChannel",
  "ssmmessages:OpenDataChannel",
  "ec2messages:AcknowledgeMessage",
  "ec2messages:DeleteMessage",
  "ec2messages:FailMessage",
  "ec2messages:GetEndpoint",
  "ec2messages:GetMessages",
  "ec2messages:SendReply",
];

describe("review fixes: bridge role and Lambda timeouts", () => {
  let t: Template;
  let bridgeRoleId: string;
  let bridgeRole: Resource;
  /** Every statement the bridge role gets: its inline policies and attached AWS::IAM::Policy resources. */
  let bridgeStatements: Statement[];

  beforeAll(() => {
    const app = new cdk.App({ context: { ...CDK_JSON.context, "aws:cdk:bundling-stacks": [] } });
    const stack = new GovAgentStack(app, "GovAgentStack", {
      env: { account: "123456789012", region: "ap-south-1" },
      config: configFromContext(app),
    });
    t = Template.fromStack(stack);
    const roles = Object.entries(t.findResources("AWS::IAM::Role") as Record<string, Resource>).filter(([, r]) =>
      JSON.stringify(r.Properties?.["AssumeRolePolicyDocument"]).includes("ec2.amazonaws.com"),
    );
    expect(roles).toHaveLength(1);
    [[bridgeRoleId, bridgeRole]] = roles as [[string, Resource]];
    const inline = ((bridgeRole.Properties?.["Policies"] as Array<{ PolicyDocument: { Statement: Statement[] } }>) ?? []).flatMap(
      (p) => p.PolicyDocument.Statement,
    );
    const attached = Object.values(t.findResources("AWS::IAM::Policy") as Record<string, Resource>)
      .filter((p) => JSON.stringify(p.Properties?.["Roles"]).includes(`"${bridgeRoleId}"`))
      .flatMap((p) => (p.Properties?.["PolicyDocument"] as { Statement: Statement[] }).Statement);
    bridgeStatements = [...inline, ...attached];
  }, 60_000);

  it("sec-6: the bridge role has no managed policies", () => {
    expect(bridgeRole.Properties?.["ManagedPolicyArns"]).toBeUndefined();
  });

  it("sec-6: the bridge can't read parameters beyond instinct-jid and bridge-phone", () => {
    const allowed = ["parameter/govagent/instinct-jid", "parameter/govagent/bridge-phone"];
    for (const s of bridgeStatements.filter((st) => st.Effect === "Allow")) {
      const reads = asList(s.Action).filter((a) => /^ssm:(GetParameter|GetParameters|GetParametersByPath|\*)$/.test(a) || a === "*");
      if (reads.length === 0) continue;
      expect(reads).toEqual(["ssm:GetParameter"]);
      const resources = asList(s.Resource).map((r) => JSON.stringify(r));
      expect(resources).not.toContain('"*"');
      for (const r of resources) expect(allowed.some((a) => r.includes(a)), r).toBe(true);
    }
    const kmsOrSecrets = bridgeStatements.flatMap((s) => asList(s.Action)).filter((a) => /^(kms|secretsmanager):/.test(a));
    expect(kmsOrSecrets).toEqual([]);
  });

  it("sec-6: Session Manager and Run Command still work (the managed policy's other actions, on *)", () => {
    const agent = bridgeStatements.filter((s) => asList(s.Resource).includes("*"));
    expect(agent).toHaveLength(1);
    expect(agent[0]!.Effect).toBe("Allow");
    expect([...asList(agent[0]!.Action)].sort()).toEqual([...SSM_AGENT_ACTIONS].sort());
    for (const a of ["ssm:UpdateInstanceInformation", "ssmmessages:CreateControlChannel", "ssmmessages:OpenDataChannel", "ec2messages:GetMessages"]) {
      expect(asList(agent[0]!.Action)).toContain(a);
    }
  });

  it("aws-3 / conc-10: process and inbound get 240 s, the sweeper keeps 90 s", () => {
    for (const [name, timeout] of [
      ["govagent-process", 240],
      ["govagent-inbound", 240],
      ["govagent-sweeper", 90],
      ["govagent-api", 10],
    ] as const) {
      t.hasResourceProperties("AWS::Lambda::Function", { FunctionName: name, Timeout: timeout });
    }
  });

  it("aws-3 / conc-10: inbound queue visibility is 2x the inbound timeout (480 s), so a crash blocks the FIFO group at most 8 minutes", () => {
    t.hasResourceProperties("AWS::SQS::Queue", { QueueName: "govagent-inbound.fifo", VisibilityTimeout: 480 });
  });
});
