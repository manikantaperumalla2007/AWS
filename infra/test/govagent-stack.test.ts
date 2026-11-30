// Synth tests for GovAgentStack. Bundling is skipped ("aws:cdk:bundling-stacks": []),
// and the fake account makes the VPC and AMI lookups return CDK's dummy values,
// so these run offline.

import { readFileSync } from "node:fs";
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { configFromContext, GovAgentStack } from "../lib/govagent-stack.js";

const CDK_JSON = JSON.parse(readFileSync(new URL("../cdk.json", import.meta.url), "utf8")) as {
  app: string;
  context: Record<string, unknown>;
};
const SYNTH_TIMEOUT = 60_000;

interface Resource {
  Type: string;
  Properties?: Record<string, unknown>;
  DeletionPolicy?: string;
  UpdateReplacePolicy?: string;
}
interface Statement {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
}

function synth(context: Record<string, unknown> = {}): Template {
  const app = new cdk.App({ context: { ...CDK_JSON.context, ...context, "aws:cdk:bundling-stacks": [] } });
  const stack = new GovAgentStack(app, "GovAgentStack", {
    stackName: "GovAgentStack",
    env: { account: "123456789012", region: "ap-south-1" },
    config: configFromContext(app),
  });
  return Template.fromStack(stack);
}

function resources(template: Template, type: string): Array<[string, Resource]> {
  return Object.entries(template.findResources(type) as Record<string, Resource>);
}

function props(resource: Resource): Record<string, unknown> {
  return resource.Properties ?? {};
}

/** Logical id of the single resource of `type` whose property `key` equals `value`. */
function logicalId(template: Template, type: string, key: string, value: unknown): string {
  const ids = resources(template, type)
    .filter(([, r]) => props(r)[key] === value)
    .map(([id]) => id);
  expect(ids, `${type} with ${key}=${String(value)}`).toHaveLength(1);
  return ids[0] ?? "";
}

function functionId(template: Template, name: string): string {
  return logicalId(template, "AWS::Lambda::Function", "FunctionName", name);
}

function environment(template: Template, name: string): Record<string, unknown> {
  const fn = template.findResources("AWS::Lambda::Function")[functionId(template, name)] as Resource;
  return (props(fn)["Environment"] as { Variables: Record<string, unknown> }).Variables;
}

/** Statements of every inline policy attached to the role with this logical id. */
function statements(template: Template, roleId: string): Statement[] {
  return resources(template, "AWS::IAM::Policy")
    .filter(([, p]) => JSON.stringify(props(p)["Roles"]).includes(`"${roleId}"`))
    .flatMap(([, p]) => (props(p)["PolicyDocument"] as { Statement: Statement[] }).Statement);
}

function functionRoleId(template: Template, name: string): string {
  const fn = template.findResources("AWS::Lambda::Function")[functionId(template, name)] as Resource;
  return (props(fn)["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
}

/**
 * The bridge's EC2 role: `attached` holds the statements of its AWS::IAM::Policy resources,
 * `all` those plus the policies declared on the role itself.
 */
function bridgeRole(template: Template): { roleId: string; role: Resource; attached: Statement[]; all: Statement[] } {
  const ec2Roles = resources(template, "AWS::IAM::Role").filter(([, r]) =>
    JSON.stringify(props(r)["AssumeRolePolicyDocument"]).includes("ec2.amazonaws.com"),
  );
  expect(ec2Roles).toHaveLength(1);
  const [[roleId, role] = ["", { Type: "" }]] = ec2Roles;
  const inline = ((props(role)["Policies"] as Array<{ PolicyDocument: { Statement: Statement[] } }> | undefined) ?? []).flatMap(
    (p) => p.PolicyDocument.Statement,
  );
  const attached = statements(template, roleId);
  return { roleId, role, attached, all: [...inline, ...attached] };
}

const asList = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

/** Actions granted on any resource whose JSON contains `fragment` (a logical id or ARN piece). */
function actionsOn(stmts: Statement[], fragment: string): Set<string> {
  return new Set(
    stmts
      .filter((s) => s.Effect === "Allow" && asList(s.Resource).some((r) => JSON.stringify(r).includes(fragment)))
      .flatMap((s) => asList(s.Action)),
  );
}

function allActions(stmts: Statement[]): Set<string> {
  return new Set(stmts.flatMap((s) => asList(s.Action)));
}

const TABLES: Array<[name: string, partitionKey: string, sortKey?: string]> = [
  ["govagent-users", "userId"],
  ["govagent-conversations", "conversationId"],
  ["govagent-messages", "conversationId", "sk"],
  ["govagent-jobs", "jobId"],
  ["govagent-job-events", "jobId", "sk"],
  ["govagent-sites", "siteId"],
];

const FUNCTIONS: Array<[name: string, timeout: number]> = [
  ["govagent-api", 10],
  ["govagent-process", 240],
  ["govagent-inbound", 240],
  ["govagent-sweeper", 90],
];

const GET = "dynamodb:GetItem";
const PUT = "dynamodb:PutItem";
const UPDATE = "dynamodb:UpdateItem";
const QUERY = "dynamodb:Query";
const SCAN = "dynamodb:Scan";

/**
 * The requests the engine makes through DynamoStore (services/api/src/lib/store-dynamo.ts)
 * on the tables process, inbound and sweeper share.
 */
const ENGINE_TABLE_ACTIONS: Array<[table: string, actions: string[]]> = [
  ["UsersTable", [GET, UPDATE]],
  ["ConversationsTable", [GET, UPDATE]],
  ["MessagesTable", [GET, PUT, QUERY]],
  ["JobsTable", [GET, PUT, UPDATE, QUERY]],
  ["JobEventsTable", [PUT, QUERY]],
];

/**
 * AmazonSSMManagedInstanceCore v2 (aws iam get-policy-version, 2026-11-29) without
 * ssm:GetParameter and ssm:GetParameters, which it allows on every parameter.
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

const ROUTE_KEYS = [
  "POST /users",
  "PUT /users/{userId}/profile",
  "POST /conversations",
  "POST /conversations/{id}/messages",
  "GET /conversations/{id}/messages",
  "GET /jobs/{jobId}",
  "GET /jobs/{jobId}/events",
];

const OUTPUTS = [
  "ApiUrl",
  "OutboundQueueUrl",
  "InboundQueueUrl",
  "ScreenshotBucketName",
  "BridgeInstanceId",
  "UsersTableName",
  "ConversationsTableName",
  "MessagesTableName",
  "JobsTableName",
  "JobEventsTableName",
  "SitesTableName",
  "ProcessFunctionName",
  "Region",
];

describe("GovAgentStack (cdk.json defaults)", () => {
  let t: Template;
  beforeAll(() => {
    t = synth();
  }, SYNTH_TIMEOUT);

  it("creates the six tables with their keys, on-demand billing, default encryption, deleted on teardown", () => {
    t.resourceCountIs("AWS::DynamoDB::Table", 6);
    for (const [name, pk, sk] of TABLES) {
      const keySchema = [{ AttributeName: pk, KeyType: "HASH" }, ...(sk ? [{ AttributeName: sk, KeyType: "RANGE" }] : [])];
      t.hasResource("AWS::DynamoDB::Table", {
        Properties: {
          TableName: name,
          KeySchema: keySchema,
          BillingMode: "PAY_PER_REQUEST",
          SSESpecification: Match.absent(),
          GlobalSecondaryIndexes: name === "govagent-jobs" ? Match.anyValue() : Match.absent(),
        },
        DeletionPolicy: "Delete",
        UpdateReplacePolicy: "Delete",
      });
    }
  });

  it("gives the jobs table the byStatus GSI (status, createdAt, ALL)", () => {
    t.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "govagent-jobs",
      AttributeDefinitions: Match.arrayWith([
        { AttributeName: "status", AttributeType: "S" },
        { AttributeName: "createdAt", AttributeType: "S" },
      ]),
      GlobalSecondaryIndexes: [
        {
          IndexName: "byStatus",
          KeySchema: [
            { AttributeName: "status", KeyType: "HASH" },
            { AttributeName: "createdAt", KeyType: "RANGE" },
          ],
          Projection: { ProjectionType: "ALL" },
        },
      ],
    });
  });

  it("makes a private, SSE-S3, TLS-only bucket that expires only jobs/ after 7 days", () => {
    t.resourceCountIs("AWS::S3::Bucket", 1);
    t.hasResource("AWS::S3::Bucket", {
      Properties: {
        BucketName: "govagent-screenshots-123456789012-ap-south-1",
        BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        // Exactly one rule, on jobs/: the bridge build under bridge/ must not expire.
        LifecycleConfiguration: { Rules: [Match.objectLike({ Prefix: "jobs/", ExpirationInDays: 7, Status: "Enabled" })] },
      },
      DeletionPolicy: "Delete",
    });
    t.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: "Deny", Condition: { Bool: { "aws:SecureTransport": "false" } } }),
        ]),
      },
    });
    t.resourceCountIs("Custom::S3AutoDeleteObjects", 1);
  });

  it("makes four FIFO queues, SSE, no content-based dedup, TLS-only, with DLQs", () => {
    t.resourceCountIs("AWS::SQS::Queue", 4);
    for (const name of ["govagent-outbound.fifo", "govagent-outbound-dlq.fifo", "govagent-inbound.fifo", "govagent-inbound-dlq.fifo"]) {
      t.hasResourceProperties("AWS::SQS::Queue", {
        QueueName: name,
        FifoQueue: true,
        ContentBasedDeduplication: false,
        SqsManagedSseEnabled: true,
      });
    }
    const outboundDlq = logicalId(t, "AWS::SQS::Queue", "QueueName", "govagent-outbound-dlq.fifo");
    const inboundDlq = logicalId(t, "AWS::SQS::Queue", "QueueName", "govagent-inbound-dlq.fifo");
    t.hasResourceProperties("AWS::SQS::Queue", {
      QueueName: "govagent-outbound.fifo",
      VisibilityTimeout: 60,
      MessageRetentionPeriod: 4 * 24 * 3600,
      RedrivePolicy: { deadLetterTargetArn: { "Fn::GetAtt": [outboundDlq, "Arn"] }, maxReceiveCount: 5 },
    });
    t.hasResourceProperties("AWS::SQS::Queue", {
      QueueName: "govagent-inbound.fifo",
      // Twice the inbound Lambda's timeout: a crashed run blocks the one FIFO group for at most 8 minutes.
      VisibilityTimeout: 2 * 240,
      RedrivePolicy: { deadLetterTargetArn: { "Fn::GetAtt": [inboundDlq, "Arn"] }, maxReceiveCount: 3 },
    });
    t.resourceCountIs("AWS::SQS::QueuePolicy", 4);
    for (const [, policy] of resources(t, "AWS::SQS::QueuePolicy")) {
      expect(JSON.stringify(props(policy)["PolicyDocument"])).toContain('"aws:SecureTransport":"false"');
    }
  });

  it("makes four nodejs24.x arm64 functions with 7-day log groups and no reserved concurrency", () => {
    for (const [name, timeout] of FUNCTIONS) {
      t.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: name,
        Runtime: "nodejs24.x",
        Architectures: ["arm64"],
        Handler: "index.handler",
        MemorySize: 512,
        Timeout: timeout,
      });
      const fn = t.findResources("AWS::Lambda::Function")[functionId(t, name)] as Resource;
      const logGroupRef = (props(fn)["LoggingConfig"] as { LogGroup: { Ref: string } }).LogGroup.Ref;
      const logGroup = t.findResources("AWS::Logs::LogGroup")[logGroupRef] as Resource;
      expect(props(logGroup)).toMatchObject({ LogGroupName: `/aws/lambda/${name}`, RetentionInDays: 7 });
      expect(logGroup.DeletionPolicy).toBe("Delete");
    }
    t.resourceCountIs("AWS::Logs::LogGroup", 4);
    // Includes CDK's own helper function (bucket auto-delete): the account limit is 10 in total.
    for (const [, fn] of resources(t, "AWS::Lambda::Function")) {
      expect(props(fn)["ReservedConcurrentExecutions"]).toBeUndefined();
    }
  });

  it("sets the config.ts environment, with PROCESS_FUNCTION_NAME on api only", () => {
    const processId = functionId(t, "govagent-process");
    for (const [name] of FUNCTIONS) {
      const env = environment(t, name);
      expect(env).toMatchObject({
        TABLE_USERS: { Ref: logicalId(t, "AWS::DynamoDB::Table", "TableName", "govagent-users") },
        TABLE_CONVERSATIONS: { Ref: logicalId(t, "AWS::DynamoDB::Table", "TableName", "govagent-conversations") },
        TABLE_MESSAGES: { Ref: logicalId(t, "AWS::DynamoDB::Table", "TableName", "govagent-messages") },
        TABLE_JOBS: { Ref: logicalId(t, "AWS::DynamoDB::Table", "TableName", "govagent-jobs") },
        TABLE_JOB_EVENTS: { Ref: logicalId(t, "AWS::DynamoDB::Table", "TableName", "govagent-job-events") },
        TABLE_SITES: { Ref: logicalId(t, "AWS::DynamoDB::Table", "TableName", "govagent-sites") },
        OUTBOUND_QUEUE_URL: { Ref: logicalId(t, "AWS::SQS::Queue", "QueueName", "govagent-outbound.fifo") },
        SCREENSHOT_BUCKET: { Ref: logicalId(t, "AWS::S3::Bucket", "BucketName", "govagent-screenshots-123456789012-ap-south-1") },
        API_KEY_PARAM: "/govagent/api-key",
        ROUTER_PROVIDER: "gemini",
        ROUTER_MODEL_ID: "gemini-3.5-flash-lite",
        ROUTER_THINKING_LEVEL: "MINIMAL",
        ROUTER_FALLBACK_MODEL_ID: "gemini-3.6-flash",
        ROUTER_FALLBACK_THINKING_LEVEL: "MINIMAL",
        GEMINI_API_KEY_PARAM: "/govagent/gemini-api-key",
        NODE_OPTIONS: "--enable-source-maps",
      });
      if (name === "govagent-api") expect(env["PROCESS_FUNCTION_NAME"]).toEqual({ Ref: processId });
      else expect(env).not.toHaveProperty("PROCESS_FUNCTION_NAME");
    }
  });

  it("triggers inbound from the inbound queue one message at a time", () => {
    t.resourceCountIs("AWS::Lambda::EventSourceMapping", 1);
    t.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      BatchSize: 1,
      EventSourceArn: { "Fn::GetAtt": [logicalId(t, "AWS::SQS::Queue", "QueueName", "govagent-inbound.fifo"), "Arn"] },
      FunctionName: { Ref: functionId(t, "govagent-inbound") },
    });
  });

  it("runs the sweeper every minute, without async retries", () => {
    const sweeper = functionId(t, "govagent-sweeper");
    t.resourceCountIs("AWS::Events::Rule", 1);
    t.hasResourceProperties("AWS::Events::Rule", {
      ScheduleExpression: "rate(1 minute)",
      State: "ENABLED",
      Targets: [Match.objectLike({ Arn: { "Fn::GetAtt": [sweeper, "Arn"] } })],
    });
    t.hasResourceProperties("AWS::Lambda::EventInvokeConfig", { FunctionName: { Ref: sweeper }, MaximumRetryAttempts: 0 });
    // process: a retried async run could plan twice or forward a reply to Instinct twice.
    t.hasResourceProperties("AWS::Lambda::EventInvokeConfig", {
      FunctionName: { Ref: functionId(t, "govagent-process") },
      MaximumRetryAttempts: 0,
    });
    t.resourceCountIs("AWS::Lambda::EventInvokeConfig", 2);
  });

  it("exposes exactly the seven Section 6 routes on the api Lambda, with CORS and stage throttling", () => {
    t.hasResourceProperties("AWS::ApiGatewayV2::Api", {
      Name: "govagent-api",
      ProtocolType: "HTTP",
      CorsConfiguration: {
        AllowOrigins: ["*"],
        AllowHeaders: ["content-type", "x-api-key"],
        AllowMethods: ["GET", "POST", "PUT", "OPTIONS"],
      },
    });
    const routes = resources(t, "AWS::ApiGatewayV2::Route").map(([, r]) => props(r));
    expect(routes.map((r) => r["RouteKey"]).sort()).toEqual([...ROUTE_KEYS].sort());

    const [[integrationId, integration] = ["", { Type: "" }], ...others] = resources(t, "AWS::ApiGatewayV2::Integration");
    expect(others).toHaveLength(0);
    expect(props(integration)).toMatchObject({
      IntegrationType: "AWS_PROXY",
      IntegrationUri: { "Fn::GetAtt": [functionId(t, "govagent-api"), "Arn"] },
    });
    for (const route of routes) {
      expect(route["Target"]).toEqual({ "Fn::Join": ["", ["integrations/", { Ref: integrationId }]] });
    }
    t.hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      StageName: "$default",
      AutoDeploy: true,
      DefaultRouteSettings: { ThrottlingRateLimit: 30, ThrottlingBurstLimit: 60 },
    });
  });

  it("creates only the three plain String parameters, never the SecureStrings", () => {
    const params = resources(t, "AWS::SSM::Parameter").map(([, p]) => props(p));
    expect(params.map((p) => [p["Name"], p["Type"], p["Value"]]).sort()).toEqual(
      [
        ["/govagent/instinct-jid", "String", "16506401551@s.whatsapp.net"],
        ["/govagent/router-model-id", "String", "gemini-3.5-flash-lite"],
        ["/govagent/router-provider", "String", "gemini"],
      ].sort(),
    );
  });

  it("builds the bridge host: t3.small, public IP, IMDSv2, 20 GB encrypted gp3, no inbound rules", () => {
    t.resourceCountIs("AWS::EC2::Instance", 1);
    t.hasResourceProperties("AWS::EC2::Instance", {
      InstanceType: "t3.small",
      ImageId: Match.stringLikeRegexp("al2023-ami-.*-x86_64"),
      BlockDeviceMappings: [{ DeviceName: "/dev/xvda", Ebs: { VolumeSize: 20, VolumeType: "gp3", Encrypted: true } }],
      NetworkInterfaces: [Match.objectLike({ AssociatePublicIpAddress: true, DeviceIndex: "0" })],
    });
    t.hasResourceProperties("AWS::EC2::LaunchTemplate", { LaunchTemplateData: { MetadataOptions: { HttpTokens: "required" } } });

    t.resourceCountIs("AWS::EC2::SecurityGroup", 1);
    t.hasResourceProperties("AWS::EC2::SecurityGroup", {
      SecurityGroupIngress: Match.absent(),
      SecurityGroupEgress: [Match.objectLike({ CidrIp: "0.0.0.0/0", IpProtocol: "-1" })],
    });
    t.resourceCountIs("AWS::EC2::SecurityGroupIngress", 0);
  });

  it("only prepares the bridge host in user data (Node, user, directories), no service", () => {
    const [[, instance] = ["", { Type: "" }]] = resources(t, "AWS::EC2::Instance");
    const userData = (props(instance)["UserData"] as { "Fn::Base64": string })["Fn::Base64"];
    expect(userData).toContain("dnf install -y nodejs24 || dnf install -y nodejs22");
    expect(userData).toContain("useradd --system");
    expect(userData).toContain("-m 700 /var/lib/govagent-bridge/auth_info");
    expect(userData).toContain("-o govagent -g govagent -m 755 /opt/govagent-bridge");
    expect(userData).not.toMatch(/systemctl|\.service/);
  });

  it("gives the bridge role the SSM agent actions plus exactly its queue, bucket and parameter access", () => {
    const { roleId, role, attached: s } = bridgeRole(t);
    // No managed policy: AmazonSSMManagedInstanceCore would let the host read every parameter.
    expect(props(role)["ManagedPolicyArns"]).toBeUndefined();
    t.hasResourceProperties("AWS::IAM::InstanceProfile", { Roles: [{ Ref: roleId }] });

    expect(actionsOn(s, "OutboundQueue")).toEqual(
      new Set(["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]),
    );
    expect(actionsOn(s, "InboundQueue")).toEqual(new Set(["sqs:SendMessage", "sqs:GetQueueAttributes"]));
    expect(actionsOn(s, "/jobs/*")).toEqual(new Set(["s3:PutObject"]));
    expect(actionsOn(s, "/bridge/*")).toEqual(new Set(["s3:GetObject"]));
    // Exactly the two plain parameters the bridge reads; never the /govagent/* SecureStrings.
    expect(actionsOn(s, ":ssm:ap-south-1:123456789012:parameter/govagent/instinct-jid")).toEqual(new Set(["ssm:GetParameter"]));
    expect(actionsOn(s, ":ssm:ap-south-1:123456789012:parameter/govagent/bridge-phone")).toEqual(new Set(["ssm:GetParameter"]));
    expect(actionsOn(s, ":ssm:ap-south-1:123456789012:parameter/govagent/*").size).toBe(0);
    expect(actionsOn(s, "api-key").size).toBe(0);
    expect(actionsOn(s, "gemini-api-key").size).toBe(0);
    expect(allActions(s).size).toBe(8); // nothing beyond the grants above
  });

  it("lets the bridge read only its two plain parameters, with no KMS or Secrets Manager access", () => {
    const { all } = bridgeRole(t);
    const allowed = ["parameter/govagent/instinct-jid", "parameter/govagent/bridge-phone"];
    for (const s of all.filter((st) => st.Effect === "Allow")) {
      const reads = asList(s.Action).filter((a) => /^ssm:(GetParameter|GetParameters|GetParametersByPath|\*)$/.test(a) || a === "*");
      if (reads.length === 0) continue;
      expect(reads).toEqual(["ssm:GetParameter"]);
      const arns = asList(s.Resource).map((r) => JSON.stringify(r));
      expect(arns).not.toContain('"*"');
      for (const arn of arns) expect(allowed.some((a) => arn.includes(a)), arn).toBe(true);
    }
    const kmsOrSecrets = all.flatMap((s) => asList(s.Action)).filter((a) => /^(kms|secretsmanager):/.test(a));
    expect(kmsOrSecrets).toEqual([]);
  });

  it("keeps Session Manager and Run Command working on the bridge: the managed policy's other actions, on *", () => {
    const agent = bridgeRole(t).all.filter((s) => asList(s.Resource).includes("*"));
    expect(agent).toHaveLength(1);
    expect(agent[0]!.Effect).toBe("Allow");
    expect([...asList(agent[0]!.Action)].sort()).toEqual([...SSM_AGENT_ACTIONS].sort());
    for (const a of [
      "ssm:UpdateInstanceInformation",
      "ssmmessages:CreateControlChannel",
      "ssmmessages:OpenDataChannel",
      "ec2messages:GetMessages",
    ]) {
      expect(asList(agent[0]!.Action)).toContain(a);
    }
  });

  it("has no wildcard actions, and Resource \"*\" only for the bridge's SSM agent actions", () => {
    const docs = [
      ...resources(t, "AWS::IAM::Policy").map(([, p]) => props(p)["PolicyDocument"]),
      ...resources(t, "AWS::IAM::Role").flatMap(([, r]) =>
        ((props(r)["Policies"] as Array<{ PolicyDocument: unknown }> | undefined) ?? []).map((p) => p.PolicyDocument),
      ),
    ] as Array<{ Statement: Statement[] }>;
    expect(docs.length).toBeGreaterThan(0);
    for (const s of docs.flatMap((d) => d.Statement)) {
      for (const action of asList(s.Action)) expect(action).not.toContain("*");
      // The SSM agent's actions mostly take no ARN; they never include reading parameters.
      if (asList(s.Resource).includes("*")) expect(asList(s.Action)).toEqual(SSM_AGENT_ACTIONS);
    }
  });

  it("scopes the api Lambda to its tables, the process Lambda, its API key and screenshot reads", () => {
    const s = statements(t, functionRoleId(t, "govagent-api"));
    expect(actionsOn(s, "UsersTable")).toEqual(new Set([GET, PUT, UPDATE]));
    expect(actionsOn(s, "ConversationsTable")).toEqual(new Set([GET, PUT, UPDATE]));
    expect(actionsOn(s, "MessagesTable")).toEqual(new Set([PUT, QUERY]));
    // Read-only: a job by its id, a job's events by range. UpdateItem only for the guest quota counters.
    expect(actionsOn(s, "JobsTable")).toEqual(new Set([GET]));
    expect(actionsOn(s, "JobEventsTable")).toEqual(new Set([QUERY, UPDATE]));
    expect(actionsOn(s, "SitesTable").size).toBe(0);
    expect(actionsOn(s, functionId(t, "govagent-process"))).toEqual(new Set(["lambda:InvokeFunction"]));
    expect(actionsOn(s, "parameter/govagent/api-key")).toEqual(new Set(["ssm:GetParameter"]));
    expect(actionsOn(s, "parameter/govagent/gemini-api-key").size).toBe(0);
    expect(actionsOn(s, "/jobs/*")).toEqual(new Set(["s3:GetObject"]));
    const all = allActions(s);
    for (const forbidden of ["bedrock:InvokeModel", "sqs:SendMessage", "s3:PutObject"]) expect(all).not.toContain(forbidden);
  });

  it("grants for every kind of DynamoDB request the store sends, and no other", () => {
    // The Lambdas' table grants list single actions, so a new kind of request in the store needs a new grant.
    const store = readFileSync(new URL("../../services/api/src/lib/store-dynamo.ts", import.meta.url), "utf8");
    const sent = new Set([...store.matchAll(/new (\w+)Command\(/g)].map((m) => m[1]));
    expect(sent).toEqual(new Set(["Get", "Put", "Update", "Query", "Scan"]));

    const granted = FUNCTIONS.flatMap(([name]) => [...allActions(statements(t, functionRoleId(t, name)))]);
    expect(new Set(granted.filter((a) => a.startsWith("dynamodb:")))).toEqual(new Set([GET, PUT, UPDATE, QUERY, SCAN]));
  });

  it("allows the engine Lambdas only the DynamoDB requests the store makes on the job tables", () => {
    for (const name of ["govagent-process", "govagent-inbound", "govagent-sweeper"]) {
      const s = statements(t, functionRoleId(t, name));
      for (const [table, actions] of ENGINE_TABLE_ACTIONS) {
        // Only planning (process) counts guest jobs with Store.consumeQuota, an UpdateItem on the job events.
        const extra = name === "govagent-process" && table === "JobEventsTable" ? [UPDATE] : [];
        expect(actionsOn(s, table), `${name} on ${table}`).toEqual(new Set([...actions, ...extra]));
      }
    }
  });

  it("scopes the process Lambda: sites scan, outbound send, Gemini key, Bedrock", () => {
    const s = statements(t, functionRoleId(t, "govagent-process"));
    expect(actionsOn(s, "/index/*")).toContain(QUERY); // byStatus GSI
    expect(actionsOn(s, "SitesTable")).toEqual(new Set([SCAN]));
    expect(actionsOn(s, "OutboundQueue")).toEqual(new Set(["sqs:SendMessage"]));
    expect(actionsOn(s, "parameter/govagent/gemini-api-key")).toEqual(new Set(["ssm:GetParameter"]));
    expect(actionsOn(s, "parameter/govagent/api-key").size).toBe(0);
    // The Converse API needs InvokeModel only.
    expect(actionsOn(s, ":inference-profile/*")).toEqual(new Set(["bedrock:InvokeModel"]));
    expect(actionsOn(s, "::foundation-model/*")).toEqual(new Set(["bedrock:InvokeModel"]));
    expect(allActions(s)).not.toContain("sqs:ReceiveMessage");
    expect(allActions(s)).not.toContain("lambda:InvokeFunction");
  });

  it("lets inbound consume the inbound queue and append to sites; the sweeper touches neither", () => {
    const inbound = statements(t, functionRoleId(t, "govagent-inbound"));
    for (const action of ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"]) {
      expect(actionsOn(inbound, "InboundQueue")).toContain(action);
    }
    expect(actionsOn(inbound, "SitesTable")).toEqual(new Set([UPDATE]));
    expect(actionsOn(inbound, "OutboundQueue")).toEqual(new Set(["sqs:SendMessage"]));
    expect(allActions(inbound)).toContain("bedrock:InvokeModel");

    const sweeper = statements(t, functionRoleId(t, "govagent-sweeper"));
    expect(actionsOn(sweeper, "SitesTable").size).toBe(0);
    expect(actionsOn(sweeper, "JobsTable")).toContain(UPDATE);
    expect(actionsOn(sweeper, "OutboundQueue")).toEqual(new Set(["sqs:SendMessage"]));
    expect(actionsOn(sweeper, "InboundQueue").size).toBe(0);
    expect(allActions(sweeper)).toContain("bedrock:InvokeModel");
  });

  it("outputs exactly the documented ids", () => {
    expect(Object.keys(t.toJSON()["Outputs"] as object).sort()).toEqual([...OUTPUTS].sort());
  });
});

describe("GovAgentStack (Bedrock router, no bridge, context given as CLI strings)", () => {
  let t: Template;
  beforeAll(() => {
    t = synth({
      createBridge: "false",
      routerProvider: "bedrock",
      routerModelId: "in.anthropic.claude-sonnet-5",
      routerThinkingLevel: "",
      routerFallbackModelId: "",
      routerFallbackThinkingLevel: "",
    });
  }, SYNTH_TIMEOUT);

  it("leaves out the bridge host and its output", () => {
    for (const type of ["AWS::EC2::Instance", "AWS::EC2::SecurityGroup", "AWS::EC2::LaunchTemplate", "AWS::IAM::InstanceProfile"]) {
      t.resourceCountIs(type, 0);
    }
    expect(Object.keys(t.toJSON()["Outputs"] as object).sort()).toEqual(OUTPUTS.filter((o) => o !== "BridgeInstanceId").sort());
  });

  it("passes the router settings through and omits the empty optional ones", () => {
    for (const [name] of FUNCTIONS) {
      const env = environment(t, name);
      expect(env).toMatchObject({ ROUTER_PROVIDER: "bedrock", ROUTER_MODEL_ID: "in.anthropic.claude-sonnet-5" });
      for (const unset of ["ROUTER_THINKING_LEVEL", "ROUTER_FALLBACK_MODEL_ID", "ROUTER_FALLBACK_THINKING_LEVEL"]) {
        expect(env).not.toHaveProperty(unset);
      }
    }
    t.hasResourceProperties("AWS::SSM::Parameter", { Name: "/govagent/router-provider", Value: "bedrock" });
    t.hasResourceProperties("AWS::SSM::Parameter", { Name: "/govagent/router-model-id", Value: "in.anthropic.claude-sonnet-5" });
  });
});

describe("configFromContext", () => {
  const config = (context: Record<string, unknown>) =>
    configFromContext(new cdk.App({ context: { ...CDK_JSON.context, ...context } }));

  it("reads the cdk.json defaults", () => {
    expect(CDK_JSON.app).toBe("npx tsx bin/app.ts");
    expect(config({})).toEqual({
      routerProvider: "gemini",
      routerModelId: "gemini-3.5-flash-lite",
      routerThinkingLevel: "MINIMAL",
      routerFallbackModelId: "gemini-3.6-flash",
      routerFallbackThinkingLevel: "MINIMAL",
      instinctJid: "16506401551@s.whatsapp.net",
      createBridge: true,
      bridgeInstanceType: "t3.small",
    });
  });

  it("leaves the optional router settings empty when they are not given", () => {
    const optional = ["routerThinkingLevel", "routerFallbackModelId", "routerFallbackThinkingLevel"];
    const required = Object.fromEntries(Object.entries(CDK_JSON.context).filter(([key]) => !optional.includes(key)));
    expect(configFromContext(new cdk.App({ context: required }))).toMatchObject({
      routerThinkingLevel: "",
      routerFallbackModelId: "",
      routerFallbackThinkingLevel: "",
    });
  });

  it("accepts booleans given as strings and normalises the provider", () => {
    expect(config({ createBridge: "false", routerProvider: " Bedrock " })).toMatchObject({
      createBridge: false,
      routerProvider: "bedrock",
    });
  });

  it("rejects bad or missing values", () => {
    expect(() => config({ routerProvider: "openai" })).toThrow(/routerProvider/);
    expect(() => config({ createBridge: "yes" })).toThrow(/createBridge/);
    expect(() => config({ routerModelId: "  " })).toThrow(/routerModelId/);
    expect(() => config({ instinctJid: "" })).toThrow(/instinctJid/);
  });
});
