// Shared by scripts/cdk.mjs and scripts/package-release.mjs, and kept free of side effects so tests can import it.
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
