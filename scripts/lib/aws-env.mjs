// Helpers for scripts/cdk.mjs, kept apart so tests can import them without running CDK.

/** Removes `--profile <name>` or `--profile=<name>` from args and returns the name. */
export function takeProfile(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--profile" && argv[i + 1]) return argv.splice(i, 2)[1];
    if (argv[i].startsWith("--profile=")) return argv.splice(i, 1)[0].slice("--profile=".length);
  }
  return undefined;
}

/** Environment variables for a profile, from `aws configure export-credentials --format process` output. */
export function credentialsEnv(processJson, region) {
  const c = JSON.parse(processJson);
  const out = { AWS_ACCESS_KEY_ID: c.AccessKeyId, AWS_SECRET_ACCESS_KEY: c.SecretAccessKey };
  if (c.SessionToken) out.AWS_SESSION_TOKEN = c.SessionToken;
  if (region) out.AWS_REGION = region;
  return out;
}
