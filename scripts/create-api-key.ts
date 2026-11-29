// Creates the shared API key: SSM SecureString /govagent/api-key (PRD Section 6;
// CloudFormation can't create SecureStrings, DECISIONS.md).
//
//   npm run create-api-key                    # create it if missing
//   npm run create-api-key -- --rotate        # replace it (old key stops working)
//   npm run create-api-key -- --print         # also print the new value (default: never)
//
// The value is 32 random bytes, base64url. The CLI scripts read it from SSM,
// so you normally never need to see it.

import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { SSM_PARAMS } from "../services/api/src/lib/config.js";
import { loadLocalEnv } from "./lib/env-file.js";
import { awsRegion } from "./lib/stack.js";

const NAME = SSM_PARAMS.apiKey;

async function exists(ssm: SSMClient): Promise<number | null> {
  try {
    // No decryption: only checking that it's there.
    const res = await ssm.send(new GetParameterCommand({ Name: NAME, WithDecryption: false }));
    return res.Parameter?.Version ?? 0;
  } catch (err) {
    if ((err as Error).name === "ParameterNotFound") return null;
    throw err;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { rotate: { type: "boolean", default: false }, print: { type: "boolean", default: false } },
  });
  await loadLocalEnv();
  const region = awsRegion();
  const ssm = new SSMClient({ region });
  const where = `SSM Parameter Store, ${region}: ${NAME} (Systems Manager > Parameter Store > ${NAME} > Show decrypted value)`;

  const version = await exists(ssm);
  if (version !== null && !values.rotate) {
    console.log(`${NAME} already exists (version ${version}); nothing changed. Pass --rotate to replace it.`);
    console.log(`Find it in ${where}`);
    return;
  }

  const value = randomBytes(32).toString("base64url");
  try {
    await ssm.send(
      new PutParameterCommand({
        Name: NAME,
        Value: value,
        Type: "SecureString",
        Overwrite: values.rotate,
        Description: "Gov Website Agent API key (x-api-key header)",
      }),
    );
  } catch (err) {
    if ((err as Error).name === "ParameterAlreadyExists") {
      throw new Error(`${NAME} was created by someone else just now; nothing changed. Pass --rotate to replace it.`);
    }
    throw err;
  }

  console.log(`${version === null ? "Created" : "Rotated"} ${NAME} as a SecureString.`);
  console.log(`Find it in ${where}`);
  if (version !== null) console.log("The API caches the key for up to 5 minutes, so the old key may work a little longer.");
  if (values.print) console.log(`API key: ${value}`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(`create-api-key: ${(err as Error).message}`);
    process.exit(1);
  },
);
