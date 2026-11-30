// GovAgentStack: every AWS resource of the MVP (PRD Phase 2, Sections 4, 6, 7, 11).
// Env var and SSM names come from services/api/src/lib/config.ts, the contract
// with the Lambdas; output ids are the contract with the scripts and the
// bridge deploy script.

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as cdk from "aws-cdk-lib";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as ssm from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";
import { ENV, SSM_PARAMS } from "../../services/api/src/lib/config.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HANDLERS_DIR = path.join(REPO_ROOT, "services/api/src/handlers");

const { Duration, RemovalPolicy } = cdk;

// ---------------------------------------------------------------- config

const ROUTER_PROVIDERS = ["gemini", "bedrock"] as const;
type RouterProvider = (typeof ROUTER_PROVIDERS)[number];

/** Deploy-time settings, from cdk.json context (override with `-c key=value`). */
export interface GovAgentConfig {
  routerProvider: RouterProvider;
  routerModelId: string;
  /** Gemini thinking level for routerModelId, e.g. "MINIMAL"; empty = not set. */
  routerThinkingLevel: string;
  /** Same-provider model tried when routerModelId is overloaded; empty = none. */
  routerFallbackModelId: string;
  /** Gemini thinking level for routerFallbackModelId; empty = the model's default. */
  routerFallbackThinkingLevel: string;
  /** WhatsApp JID of Instinct, read by the bridge from SSM. */
  instinctJid: string;
  createBridge: boolean;
  bridgeInstanceType: string;
}

/** Reads and checks the context. Values given with -c arrive as strings, so booleans accept "true"/"false". */
export function configFromContext(scope: Construct): GovAgentConfig {
  const read = (key: string, required: boolean): string => {
    const raw: unknown = scope.node.tryGetContext(key);
    const value = raw === undefined || raw === null ? "" : String(raw).trim();
    if (required && !value) throw new Error(`CDK context "${key}" is missing: set it in cdk.json or pass -c ${key}=...`);
    return value;
  };

  const routerProvider = read("routerProvider", true).toLowerCase();
  if (!(ROUTER_PROVIDERS as readonly string[]).includes(routerProvider)) {
    throw new Error(`CDK context "routerProvider" must be one of ${ROUTER_PROVIDERS.join(", ")}, got "${routerProvider}"`);
  }
  const createBridge = read("createBridge", true).toLowerCase();
  if (createBridge !== "true" && createBridge !== "false") {
    throw new Error(`CDK context "createBridge" must be true or false, got "${createBridge}"`);
  }
  return {
    routerProvider: routerProvider as RouterProvider,
    routerModelId: read("routerModelId", true),
    routerThinkingLevel: read("routerThinkingLevel", false),
    routerFallbackModelId: read("routerFallbackModelId", false),
    routerFallbackThinkingLevel: read("routerFallbackThinkingLevel", false),
    instinctJid: read("instinctJid", true),
    createBridge: createBridge === "true",
    bridgeInstanceType: read("bridgeInstanceType", true),
  };
}

// ---------------------------------------------------------------- constants

// process and inbound can make two LLM calls in one run (planning + extractor, or a
// supervisor call per Instinct event). The LLM client bounds every call (time budget:
// packages/shared/src/llm/index.ts); with a fallback model set, two calls take about
// 2 minutes at worst, so 240 s lets them finish, or the engine's own error handling
// run, instead of Lambda killing the run mid-step. The sweeper stays at 90 s: a run that
// is cut short is redone by the next one a minute later.
const FUNCTION_TIMEOUT_SECONDS = { api: 10, process: 240, inbound: 240, sweeper: 90 } as const;
type FunctionKey = keyof typeof FUNCTION_TIMEOUT_SECONDS;

/**
 * Inbound queue visibility: 2x the inbound timeout, not AWS's usual 6x. All Instinct
 * messages share one FIFO group, so a run that crashes or times out blocks every later
 * message (an OTP request, a DONE) until its visibility runs out: 2x caps that at
 * 8 minutes, 6x would be 24, long past the 10-minute silence timeout and any OTP's life.
 * The 6x margin is time for Lambda to retry a throttled invocation before the message
 * reappears; with one message group only one inbound run is in flight, so 480 s is
 * still plenty for that.
 */
const INBOUND_VISIBILITY_SECONDS = FUNCTION_TIMEOUT_SECONDS.inbound * 2;

/**
 * AmazonSSMManagedInstanceCore (version v2, copied action for action) minus
 * ssm:GetParameter and ssm:GetParameters: the managed policy allows those on every
 * parameter, so anything running on the bridge could decrypt the /govagent/ SecureStrings
 * (the API key, the Gemini key). The bridge keeps a GetParameter grant for its two plain
 * parameters only. These actions keep the SSM agent, Session Manager and Run Command
 * (deploy-bridge.sh, bridge-logs.sh) working; none of them reads parameter values.
 */
const BRIDGE_SSM_AGENT_ACTIONS = [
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
] as const;

/**
 * The only DynamoDB requests DynamoStore makes (services/api/src/lib/store-dynamo.ts):
 * nothing deletes, batches or describes, so no Lambda is allowed to.
 */
const DB = {
  get: "dynamodb:GetItem",
  put: "dynamodb:PutItem",
  update: "dynamodb:UpdateItem",
  query: "dynamodb:Query",
  scan: "dynamodb:Scan",
} as const;

/** Section 6 routes; all go to the api Lambda. */
const API_ROUTES: ReadonlyArray<readonly [apigwv2.HttpMethod, string]> = [
  [apigwv2.HttpMethod.POST, "/users"],
  [apigwv2.HttpMethod.PUT, "/users/{userId}/profile"],
  [apigwv2.HttpMethod.POST, "/conversations"],
  [apigwv2.HttpMethod.POST, "/conversations/{id}/messages"],
  [apigwv2.HttpMethod.GET, "/conversations/{id}/messages"],
  [apigwv2.HttpMethod.GET, "/jobs/{jobId}"],
  [apigwv2.HttpMethod.GET, "/jobs/{jobId}/events"],
];

/**
 * esbuild runs locally (no Docker). ESM output needs `require` shimmed for
 * CommonJS deps; the AWS SDK is bundled so Lambda runs the version we test with.
 */
const BUNDLING: nodejs.BundlingOptions = {
  format: nodejs.OutputFormat.ESM,
  target: "node24",
  minify: true,
  sourceMap: true,
  mainFields: ["module", "main"],
  banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
  bundleAwsSDK: true,
};

const FIFO_QUEUE: Pick<sqs.QueueProps, "fifo" | "contentBasedDeduplication" | "encryption" | "enforceSSL"> = {
  fifo: true,
  // Outbound uses a unique dedup id per message, inbound the WhatsApp message id (DECISIONS.md, question 5).
  contentBasedDeduplication: false,
  encryption: sqs.QueueEncryption.SQS_MANAGED,
  enforceSSL: true,
};

/**
 * Bridge host setup only (first boot); the bridge deploy script installs the app,
 * env file and systemd unit later via SSM. Users and directories come first so a
 * failed package install still leaves them in place. Output: /var/log/cloud-init-output.log.
 */
const BRIDGE_USER_DATA = [
  "set -euxo pipefail",
  "id -u govagent >/dev/null 2>&1 || useradd --system --home-dir /opt/govagent-bridge --shell /sbin/nologin govagent",
  "install -d -o govagent -g govagent -m 755 /opt/govagent-bridge",
  "install -d -o govagent -g govagent -m 700 /var/lib/govagent-bridge",
  "install -d -o govagent -g govagent -m 700 /var/lib/govagent-bridge/auth_info",
  "dnf install -y nodejs24 || dnf install -y nodejs22",
  "node --version",
];

// ---------------------------------------------------------------- stack

export interface GovAgentStackProps extends cdk.StackProps {
  config: GovAgentConfig;
}

export class GovAgentStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GovAgentStackProps) {
    super(scope, id, props);
    const { config } = props;

    // DynamoDB (Section 4). The Instinct lock item lives in the jobs table.
    const users = this.table("UsersTable", "govagent-users", "userId");
    const conversations = this.table("ConversationsTable", "govagent-conversations", "conversationId");
    const messages = this.table("MessagesTable", "govagent-messages", "conversationId", "sk");
    const jobs = this.table("JobsTable", "govagent-jobs", "jobId");
    jobs.addGlobalSecondaryIndex({
      indexName: "byStatus",
      partitionKey: { name: "status", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "createdAt", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    const jobEvents = this.table("JobEventsTable", "govagent-job-events", "jobId", "sk");
    const sites = this.table("SitesTable", "govagent-sites", "siteId");

    // Screenshots (Section 4, 7): kept 7 days. "bridge/" holds the bridge build and never expires.
    const bucket = new s3.Bucket(this, "ScreenshotBucket", {
      bucketName: `govagent-screenshots-${this.account}-${this.region}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ id: "expire-job-screenshots", prefix: "jobs/", expiration: Duration.days(7) }],
      autoDeleteObjects: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Queues: both FIFO with one message group, so Instinct traffic stays in order.
    const outbound = new sqs.Queue(this, "OutboundQueue", {
      ...FIFO_QUEUE,
      queueName: "govagent-outbound.fifo",
      visibilityTimeout: Duration.seconds(60),
      retentionPeriod: Duration.days(4),
      deadLetterQueue: { queue: this.deadLetterQueue("OutboundDlq", "govagent-outbound-dlq.fifo"), maxReceiveCount: 5 },
    });
    const inbound = new sqs.Queue(this, "InboundQueue", {
      ...FIFO_QUEUE,
      queueName: "govagent-inbound.fifo",
      visibilityTimeout: Duration.seconds(INBOUND_VISIBILITY_SECONDS),
      deadLetterQueue: { queue: this.deadLetterQueue("InboundDlq", "govagent-inbound-dlq.fifo"), maxReceiveCount: 3 },
    });

    // Lambdas. No reserved concurrency: the account limit is 10 in total.
    const commonEnv: Record<string, string> = {
      [ENV.TABLE_USERS]: users.tableName,
      [ENV.TABLE_CONVERSATIONS]: conversations.tableName,
      [ENV.TABLE_MESSAGES]: messages.tableName,
      [ENV.TABLE_JOBS]: jobs.tableName,
      [ENV.TABLE_JOB_EVENTS]: jobEvents.tableName,
      [ENV.TABLE_SITES]: sites.tableName,
      [ENV.OUTBOUND_QUEUE_URL]: outbound.queueUrl,
      [ENV.SCREENSHOT_BUCKET]: bucket.bucketName,
      [ENV.API_KEY_PARAM]: SSM_PARAMS.apiKey,
      [ENV.ROUTER_PROVIDER]: config.routerProvider,
      [ENV.ROUTER_MODEL_ID]: config.routerModelId,
      ...(config.routerThinkingLevel ? { [ENV.ROUTER_THINKING_LEVEL]: config.routerThinkingLevel } : {}),
      ...(config.routerFallbackModelId ? { [ENV.ROUTER_FALLBACK_MODEL_ID]: config.routerFallbackModelId } : {}),
      ...(config.routerFallbackThinkingLevel
        ? { [ENV.ROUTER_FALLBACK_THINKING_LEVEL]: config.routerFallbackThinkingLevel }
        : {}),
      [ENV.GEMINI_API_KEY_PARAM]: SSM_PARAMS.geminiApiKey,
      NODE_OPTIONS: "--enable-source-maps",
    };
    // The engine catches its own errors and replies with the error template; an async retry
    // after a half-finished run could plan twice or forward a reply to Instinct twice.
    const processFn = this.nodeFunction("process", commonEnv, { retryAttempts: 0 });
    const inboundFn = this.nodeFunction("inbound", commonEnv);
    // A failed sweep is redone by the next run a minute later; async retries would only overlap it.
    const sweeperFn = this.nodeFunction("sweeper", commonEnv, { retryAttempts: 0 });
    const apiFn = this.nodeFunction("api", { ...commonEnv, [ENV.PROCESS_FUNCTION_NAME]: processFn.functionName });

    // IAM: tables and the outbound queue are granted request by request, only what the code
    // sends. The engine Lambdas (process, inbound, sweeper) share the job tables, outbound
    // queue and router LLM.
    const routerLlm = [
      this.ssmGetParameter(SSM_PARAMS.geminiApiKey),
      new iam.PolicyStatement({
        actions: ["bedrock:InvokeModel"], // all the Converse API needs
        resources: [
          this.formatArn({ service: "bedrock", region: "*", resource: "inference-profile", resourceName: "*" }),
          this.formatArn({ service: "bedrock", region: "*", account: "", resource: "foundation-model", resourceName: "*" }),
        ],
      }),
    ];
    for (const fn of [processFn, inboundFn, sweeperFn]) {
      users.grant(fn, DB.get, DB.update);
      conversations.grant(fn, DB.get, DB.update);
      messages.grant(fn, DB.get, DB.put, DB.query);
      jobs.grant(fn, DB.get, DB.put, DB.update, DB.query);
      jobEvents.grant(fn, DB.put, DB.query);
      outbound.grant(fn, "sqs:SendMessage");
      for (const statement of routerLlm) fn.addToRolePolicy(statement);
    }
    sites.grant(processFn, DB.scan); // planning reads the whole registry
    jobEvents.grant(processFn, DB.update); // planning counts guest jobs (Store.consumeQuota, item jobId "QUOTA")
    sites.grant(inboundFn, DB.update); // IMPROVISED notes are appended to the site

    users.grant(apiFn, DB.get, DB.put, DB.update);
    conversations.grant(apiFn, DB.get, DB.put, DB.update);
    messages.grant(apiFn, DB.put, DB.query);
    jobs.grant(apiFn, DB.get);
    jobEvents.grant(apiFn, DB.query, DB.update); // update: guest quotas (Store.consumeQuota)
    processFn.grantInvoke(apiFn);
    apiFn.addToRolePolicy(this.ssmGetParameter(SSM_PARAMS.apiKey));
    // Presigned screenshot URLs are signed with the api role, so it needs read access to them.
    apiFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [bucket.arnForObjects("jobs/*")] }));

    // Triggers: inbound queue (one Instinct message at a time) and the 1-minute sweeper.
    inboundFn.addEventSource(new SqsEventSource(inbound, { batchSize: 1 }));
    new events.Rule(this, "SweeperSchedule", {
      schedule: events.Schedule.rate(Duration.minutes(1)),
      targets: [new targets.LambdaFunction(sweeperFn)],
    });

    // HTTP API (Section 6). The api Lambda checks x-api-key itself.
    const httpApi = new apigwv2.HttpApi(this, "HttpApi", {
      apiName: "govagent-api",
      corsPreflight: {
        allowOrigins: ["*"],
        allowHeaders: ["content-type", "x-api-key"],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.PUT,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
      },
    });
    const integration = new HttpLambdaIntegration("ApiIntegration", apiFn);
    for (const [method, routePath] of API_ROUTES) httpApi.addRoutes({ path: routePath, methods: [method], integration });
    // HttpApi has no throttle prop for its auto-created stage, so set it on the CfnStage.
    const stage = httpApi.defaultStage?.node.defaultChild;
    if (!(stage instanceof apigwv2.CfnStage)) throw new Error("HTTP API default stage was not created");
    // Shared by the owner and all public guests, so set high enough that visitors polling (every 2-7 s
    // per open chat) do not lock the owner out. Writes are also capped per guest IP (GUEST_LIMITS).
    stage.defaultRouteSettings = { throttlingRateLimit: 30, throttlingBurstLimit: 60 };

    // Plain String parameters. The SecureStrings (/govagent/api-key, /govagent/gemini-api-key)
    // are created outside CloudFormation, which cannot create SecureStrings.
    new ssm.StringParameter(this, "InstinctJidParam", { parameterName: SSM_PARAMS.instinctJid, stringValue: config.instinctJid });
    new ssm.StringParameter(this, "RouterModelIdParam", { parameterName: SSM_PARAMS.routerModelId, stringValue: config.routerModelId });
    new ssm.StringParameter(this, "RouterProviderParam", {
      parameterName: SSM_PARAMS.routerProvider,
      stringValue: config.routerProvider,
    });

    const bridge = config.createBridge ? this.bridge(config.bridgeInstanceType, { bucket, outbound, inbound }) : null;

    const outputs: Record<string, string> = {
      ApiUrl: httpApi.apiEndpoint,
      OutboundQueueUrl: outbound.queueUrl,
      InboundQueueUrl: inbound.queueUrl,
      ScreenshotBucketName: bucket.bucketName,
      ...(bridge ? { BridgeInstanceId: bridge.instanceId } : {}),
      UsersTableName: users.tableName,
      ConversationsTableName: conversations.tableName,
      MessagesTableName: messages.tableName,
      JobsTableName: jobs.tableName,
      JobEventsTableName: jobEvents.tableName,
      SitesTableName: sites.tableName,
      ProcessFunctionName: processFn.functionName,
      Region: this.region,
    };
    for (const [outputId, value] of Object.entries(outputs)) new cdk.CfnOutput(this, outputId, { value });
  }

  private table(id: string, tableName: string, partitionKey: string, sortKey?: string): dynamodb.Table {
    return new dynamodb.Table(this, id, {
      tableName,
      partitionKey: { name: partitionKey, type: dynamodb.AttributeType.STRING },
      ...(sortKey ? { sortKey: { name: sortKey, type: dynamodb.AttributeType.STRING } } : {}),
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY,
    });
  }

  private deadLetterQueue(id: string, queueName: string): sqs.Queue {
    // Longest retention, so failed messages can still be inspected days later.
    return new sqs.Queue(this, id, { ...FIFO_QUEUE, queueName, retentionPeriod: Duration.days(14) });
  }

  private nodeFunction(
    key: FunctionKey,
    environment: Record<string, string>,
    extra: Pick<nodejs.NodejsFunctionProps, "retryAttempts"> = {},
  ): nodejs.NodejsFunction {
    const name = `govagent-${key}`;
    const construct = key.charAt(0).toUpperCase() + key.slice(1);
    const logGroup = new logs.LogGroup(this, `${construct}Logs`, {
      logGroupName: `/aws/lambda/${name}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    return new nodejs.NodejsFunction(this, `${construct}Function`, {
      functionName: name,
      entry: path.join(HANDLERS_DIR, `${key}.ts`),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: Duration.seconds(FUNCTION_TIMEOUT_SECONDS[key]),
      projectRoot: REPO_ROOT,
      depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
      bundling: BUNDLING,
      logGroup,
      environment,
      ...extra,
    });
  }

  private ssmGetParameter(...parameterNames: string[]): iam.PolicyStatement {
    return new iam.PolicyStatement({
      actions: ["ssm:GetParameter"],
      resources: parameterNames.map((name) =>
        this.formatArn({ service: "ssm", resource: "parameter", resourceName: name.replace(/^\//, "") }),
      ),
    });
  }

  /** WhatsApp bridge host (Phase 4): default VPC, public IP for egress, no inbound ports, SSM Session Manager only. */
  private bridge(
    instanceType: string,
    { bucket, outbound, inbound }: { bucket: s3.IBucket; outbound: sqs.IQueue; inbound: sqs.IQueue },
  ): ec2.Instance {
    const vpc = ec2.Vpc.fromLookup(this, "DefaultVpc", { isDefault: true });
    const securityGroup = new ec2.SecurityGroup(this, "BridgeSecurityGroup", {
      vpc,
      description: "GovAgent WhatsApp bridge: outbound only, no inbound rules",
      allowAllOutbound: true,
    });

    const role = new iam.Role(this, "BridgeRole", {
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com"),
      // Not the AWS-managed AmazonSSMManagedInstanceCore: see BRIDGE_SSM_AGENT_ACTIONS.
      // Resource "*" as in the managed policy: the agent's ssmmessages/ec2messages calls take no ARN.
      inlinePolicies: {
        SsmAgent: new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({ actions: [...BRIDGE_SSM_AGENT_ACTIONS], resources: ["*"] })],
        }),
      },
    });
    const allow = (actions: string[], resources: string[]): void => {
      role.addToPolicy(new iam.PolicyStatement({ actions, resources }));
    };
    allow(["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"], [outbound.queueArn]);
    allow(["sqs:SendMessage", "sqs:GetQueueAttributes"], [inbound.queueArn]);
    allow(["s3:PutObject"], [bucket.arnForObjects("jobs/*")]);
    allow(["s3:GetObject"], [bucket.arnForObjects("bridge/*")]);
    // Only the two plain parameters the bridge reads; never the SecureStrings under /govagent/.
    role.addToPolicy(this.ssmGetParameter(SSM_PARAMS.instinctJid, SSM_PARAMS.bridgePhone));

    const userData = ec2.UserData.forLinux();
    userData.addCommands(...BRIDGE_USER_DATA);

    return new ec2.Instance(this, "BridgeInstance", {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      associatePublicIpAddress: true,
      instanceType: new ec2.InstanceType(instanceType),
      // Cached in cdk.context.json: an AMI resolved at every deploy would replace the
      // instance whenever AWS ships a new one, wiping the WhatsApp login in auth_info.
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.X86_64, cachedInContext: true }),
      requireImdsv2: true,
      blockDevices: [
        {
          deviceName: "/dev/xvda",
          volume: ec2.BlockDeviceVolume.ebs(20, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }),
        },
      ],
      securityGroup,
      role,
      userData,
    });
  }
}
