// Runs the CDK CLI from infra/ with credentials it can always use: `node scripts/cdk.mjs <cdk args>`.
//
// CDK's own SDK doesn't resolve every profile the AWS CLI does (IAM Identity Center/SSO and `aws login` profiles
// fail with "Unable to resolve AWS account to use"). So when a profile is named (AWS_PROFILE or --profile) and
// no keys are already in the environment, ask the AWS CLI for that profile's temporary credentials and region,
// and pass them to CDK as plain environment variables. Without a profile, CDK runs unchanged.
import { spawnSync } from "node:child_process";
import { cdkBin, infraDir, profileEnv } from "./lib/cdk.mjs";

const args = process.argv.slice(2);
const env = { ...process.env };

profileEnv(args, env);
const run = spawnSync(process.execPath, [cdkBin, ...args], { cwd: infraDir, env, stdio: "inherit" });
process.exit(run.status ?? 1);
