// Shared by scripts/cdk.mjs and scripts/package-release.mjs, and kept free of side effects so tests can import it.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/** The CDK app's folder, and the CDK CLI's entry point, run with `node` so it works the same on Windows. */
export const infraDir = fileURLToPath(new URL("../../infra/", import.meta.url));
export const cdkBin = createRequire(new URL("../../infra/package.json", import.meta.url)).resolve("aws-cdk/bin/cdk");

/** Removes `--profile <name>` or `--profile=<name>` from args and returns the name. */
export function takeProfile(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--profile" && argv[i + 1]) return argv.splice(i, 2)[1];
    if (argv[i].startsWith("--profile=")) return argv.splice(i, 1)[0].slice("--profile=".length);
  }
  return undefined;
}

/** AWS profile names are plain words. Anything else is refused before it reaches a shell (Windows runs `aws` through one). */
export function isProfileName(name) {
  return /^[\w.@+-]+$/.test(name);
}

/** Environment variables for a profile, from `aws configure export-credentials --format process` output. */
export function credentialsEnv(processJson, region) {
  const c = JSON.parse(processJson);
  const out = { AWS_ACCESS_KEY_ID: c.AccessKeyId, AWS_SECRET_ACCESS_KEY: c.SecretAccessKey };
  if (c.SessionToken) out.AWS_SESSION_TOKEN = c.SessionToken;
  if (region) out.AWS_REGION = region;
  return out;
}

/**
 * When a profile is named (--profile in `args`, removed from it, or AWS_PROFILE) and no keys are in `env`, puts that
 * profile's temporary credentials and region into `env` through the AWS CLI, which resolves SSO and `aws login`
 * profiles that SDKs don't. Exits with a hint when it can't.
 */
export function profileEnv(args, env) {
  const aws = (cliArgs) => spawnSync("aws", cliArgs, { encoding: "utf8", shell: process.platform === "win32" });
  const profile = takeProfile(args) ?? env.AWS_PROFILE;
  if (!profile || env.AWS_ACCESS_KEY_ID) return;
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
