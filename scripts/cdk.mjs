// Runs the CDK CLI from infra/ with credentials it can always use: `node scripts/cdk.mjs <cdk args>`.
//
// CDK's own SDK doesn't resolve every profile the AWS CLI does (IAM Identity Center/SSO and `aws login` profiles
// fail with "Unable to resolve AWS account to use"). So when a profile is named (AWS_PROFILE or --profile) and
// no keys are already in the environment, ask the AWS CLI for that profile's temporary credentials and region,
// and pass them to CDK as plain environment variables. Without a profile, CDK runs unchanged.
import { spawnSync } from "node:child_process";
import { cdkBin, credentialsEnv, infraDir, isProfileName, takeProfile } from "./lib/cdk.mjs";

const args = process.argv.slice(2);
const env = { ...process.env };

function aws(cliArgs) {
  return spawnSync("aws", cliArgs, { encoding: "utf8", shell: process.platform === "win32" });
}

const profile = takeProfile(args) ?? env.AWS_PROFILE;
if (profile && !env.AWS_ACCESS_KEY_ID) {
  if (!isProfileName(profile)) {
    console.error(`"${profile}" isn't a valid AWS profile name.`);
    process.exit(1);
  }
  const creds = aws(["configure", "export-credentials", "--profile", profile, "--format", "process"]);
  if (creds.status !== 0) {
    console.error(`Could not get credentials for AWS profile "${profile}". If it uses SSO, run: aws sso login --profile ${profile}`);
    console.error(creds.stderr || creds.error?.message || "");
    process.exit(1);
  }
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || aws(["configure", "get", "region", "--profile", profile]).stdout?.trim();
  Object.assign(env, credentialsEnv(creds.stdout, region));
  delete env.AWS_PROFILE;
  console.error(`Using temporary credentials for AWS profile "${profile}"${region ? ` in ${region}` : ""}.`);
}
const run = spawnSync(process.execPath, [cdkBin, ...args], { cwd: infraDir, env, stdio: "inherit" });
process.exit(run.status ?? 1);
