#!/usr/bin/env node
// Puts the sample catalog (samples/daily-temperature) into the staging stack when its catalog is empty, so the smoke test always
// has a dated raster to draw. A catalog someone has published to staging is left alone.
//
//   node scripts/seed-staging.mjs cdk-outputs.json
//
// Runs in .github/workflows/deploy.yml with the deploy role's credentials, through the staging stack's writer role (which
// may only touch catalog/ and invalidate this stack's cache). Needs the AWS CLI.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stackOutputs } from "./lib/ci.mjs";

const outputs = stackOutputs(readFileSync(process.argv[2] ?? "cdk-outputs.json", "utf8"));
const { CatalogBucketName: bucket, DistributionId: distribution, WriterRoleArn: writerRole } = outputs;
if (!bucket || !distribution || !writerRole) {
  console.error("The staging stack needs WriterPrincipal set to the deploy role (scripts/ci-deploy.mjs does that); no WriterRoleArn output.");
  process.exit(1);
}

function aws(args, env = process.env) {
  const r = spawnSync("aws", args, { encoding: "utf8", env, shell: process.platform === "win32" });
  return { ok: r.status === 0, out: r.stdout ?? "", err: r.stderr ?? "" };
}

const assumed = aws(["sts", "assume-role", "--role-arn", writerRole, "--role-session-name", "seed-staging", "--query", "Credentials", "--output", "json"]);
if (!assumed.ok) {
  console.error(assumed.err);
  process.exit(1);
}
const c = JSON.parse(assumed.out);
const env = { ...process.env, AWS_ACCESS_KEY_ID: c.AccessKeyId, AWS_SECRET_ACCESS_KEY: c.SecretAccessKey, AWS_SESSION_TOKEN: c.SessionToken };

const head = aws(["s3api", "head-object", "--bucket", bucket, "--key", "catalog/catalog.json"], env);
if (head.ok) {
  console.log("Staging already has a catalog; leaving it alone.");
  process.exit(0);
}
if (!/404|Not Found/i.test(head.err)) {
  console.error(head.err);
  process.exit(1);
}
console.log(`Staging has no catalog: copying samples/daily-temperature to s3://${bucket}/catalog/`);
for (const args of [
  ["s3", "sync", "samples/daily-temperature", `s3://${bucket}/catalog`, "--only-show-errors"],
  ["cloudfront", "create-invalidation", "--distribution-id", distribution, "--paths", "/catalog/*"],
]) {
  const r = aws(args, env);
  if (!r.ok) {
    console.error(r.err);
    process.exit(1);
  }
}
console.log("Sample catalog in place.");
