// CDK entry point (cdk.json: "npx tsx bin/app.ts"). Settings come from the
// cdk.json context; account and region from the CLI's credentials.

import * as cdk from "aws-cdk-lib";
import { configFromContext, GovAgentStack } from "../lib/govagent-stack.js";

const app = new cdk.App();
new GovAgentStack(app, "GovAgentStack", {
  stackName: "GovAgentStack",
  description: "Gov Website Agent MVP backend",
  env: {
    account: process.env["CDK_DEFAULT_ACCOUNT"],
    region: process.env["CDK_DEFAULT_REGION"] ?? "ap-south-1",
  },
  config: configFromContext(app),
});
