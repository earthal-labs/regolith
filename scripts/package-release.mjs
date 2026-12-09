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

execFileSync(process.execPath, [cdkBin, "synth", "--quiet", "-c", `release=${version}`, "-c", `releaseBucket=${bucket}`, "-o", cdkOut], {
  cwd: infraDir,
  stdio: "inherit",
});

const template = join(out, "regolith.template.json");
cpSync(join(cdkOut, "Regolith.template.json"), template);
const parsed = JSON.parse(readFileSync(template, "utf8"));
if (parsed.Parameters?.BootstrapVersion) throw new Error("Release template still needs CDK bootstrap; check the synthesizer.");

const image = `public.ecr.aws/earthal-labs/regolith-ingest:${version}`;
const lines = [
  `# Regolith ${version}`,
  "",
  "## Ingest image (once per release, needs Docker)",
  "",
  "The Add Data worker runs this image on Fargate; the template names it. ECR Public is global, so one push serves every region.",
  "",
  "```bash",
  "aws ecr-public get-login-password --region us-east-1 | docker login --username AWS --password-stdin public.ecr.aws",
  `docker build -t ${image} ingest`,
  `docker push ${image}`,
  "```",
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
