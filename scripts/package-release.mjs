#!/usr/bin/env node
// Packages a release for the "Launch stack" button: a CloudFormation template whose Lambda code and viewer
// files are read from the public Earthal Labs release bucket in the stack's own region
// (<release-bucket>-<region>/<version>/...).
//
//   pnpm release:package v0.1.0 [--bucket earthal-regolith-releases] [--regions us-east-1,us-west-2]
//
// Writes release/<version>/ and prints the upload commands and the quick-create link. It uploads nothing:
// publishing is a deliberate step with AWS credentials (see docs/deploy.md).
import { execFileSync } from "node:child_process";
import { cdkBin, infraDir } from "./lib/cdk.mjs";
import { imageByDigest } from "./lib/image.mjs";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const version = args.find((a) => /^v\d+\.\d+\.\d+(-[\w.]+)?$/.test(a));
if (!version) {
  console.error("Usage: pnpm release:package v0.1.0 [--bucket earthal-regolith-releases] [--regions us-east-1]");
  process.exit(1);
}
const bucket = flag("bucket", "earthal-regolith-releases");
const regions = flag("regions", "us-east-1").split(",").filter(Boolean);

if (!existsSync(join(root, "viewer/dist/index.html"))) {
  console.error("viewer/dist is missing: run `pnpm build` first (pnpm release:package does).");
  process.exit(1);
}

const out = join(root, "release", version);
const cdkOut = join(out, "cdk.out");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// The template names the worker image by digest, so the tag can't be moved under a customer's stack. The Release
// workflow publishes the image when it tags; package after that run has passed.
const image = await imageByDigest(version);
if (!image) {
  console.error(`ghcr.io has no worker image tagged ${version} yet: wait for the Release workflow's image job, then run this again.`);
  process.exit(1);
}

execFileSync(
  process.execPath,
  [cdkBin, "synth", "--quiet", "-c", `release=${version}`, "-c", `releaseBucket=${bucket}`, "-c", `ingestImage=${image}`, "-o", cdkOut],
  {
    cwd: infraDir,
    stdio: "inherit",
  },
);

const template = join(out, "regolith.template.json");
cpSync(join(cdkOut, "Regolith.template.json"), template);
const parsed = JSON.parse(readFileSync(template, "utf8"));
if (parsed.Parameters?.BootstrapVersion) throw new Error("Release template still needs CDK bootstrap; check the synthesizer.");

const lines = [
  `# Regolith ${version}`,
  "",
  "## Ingest image",
  "",
  `The template names \`${image}\` (the ${version} tag, by digest). Check the package is public before sharing the`,
  "launch link. Nobody needs Docker.",
  "",
  "Upload, per region, with credentials for the release account:",
  "",
];
for (const region of regions) {
  const regionBucket = `${bucket}-${region}`;
  lines.push(
    `## ${region}`,
    "",
    "```bash",
    `# Lambda code and viewer files (cdk-assets, pinned in infra/, reads the manifest; \${AWS::Region} resolves to ${region})`,
    `AWS_REGION=${region} pnpm --filter infra exec cdk-assets publish --path ../release/${version}/cdk.out/Regolith.assets.json`,
    `# The template itself`,
    `aws s3 cp ${join("release", version, "regolith.template.json")} s3://${regionBucket}/${version}/regolith.template.json --region ${region}`,
    "```",
    "",
    "Launch link:",
    "",
    `https://console.aws.amazon.com/cloudformation/home?region=${region}#/stacks/quickcreate?templateURL=${encodeURIComponent(
      `https://${regionBucket}.s3.${region}.amazonaws.com/${version}/regolith.template.json`,
    )}&stackName=regolith`,
    "",
  );
}
writeFileSync(join(out, "PUBLISH.md"), lines.join("\n"));
console.log(`\nPackaged ${version} in release/${version}/. Next steps are in release/${version}/PUBLISH.md.`);
