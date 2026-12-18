#!/usr/bin/env node
// Signed-in smoke test for a deployed Regolith stack: publish a small dataset, protect its files, prove they are refused
// without access and served with it, open them again, delete the dataset. Run on staging by .github/workflows/deploy.yml.
//
//   SMOKE_TOKEN=rgl_pat_... node scripts/smoke-signed-in.mjs --viewer https://dxxxx.cloudfront.net/
//   SMOKE_TOKEN=rgl_pat_... node scripts/smoke-signed-in.mjs cdk-outputs.json
//   node scripts/smoke-signed-in.mjs cdk-outputs.json --address     # prints viewer=<ViewerUrl>, for a workflow output
//
// SMOKE_TOKEN is an access token (Account > Access tokens) of a member whose role may add data. Without one the test
// skips itself and exits 0. It takes about ten minutes: four worker jobs run one after another. Details: docs/ci.md.
import { readFileSync } from "node:fs";
import { stackOutputs } from "./lib/ci.mjs";
import { signedInSmoke } from "./lib/signed-in.mjs";

const args = process.argv.slice(2);
const at = args.indexOf("--viewer");
const outputsFile = args.find((a) => a.endsWith(".json"));
const outputs = outputsFile ? stackOutputs(readFileSync(outputsFile, "utf8")) : {};
const viewer = at >= 0 ? args[at + 1] : outputs.ViewerUrl;
if (!viewer || !/^https?:\/\//.test(viewer)) {
  console.error("Usage: SMOKE_TOKEN=... node scripts/smoke-signed-in.mjs cdk-outputs.json | --viewer <ViewerUrl>");
  process.exit(1);
}
if (args.includes("--address")) {
  console.log(`viewer=${viewer}`);
  process.exit(0);
}

const { passed, problems, skipped } = await signedInSmoke({ viewer, token: process.env.SMOKE_TOKEN ?? "", log: (line) => console.log(`...   ${line}`) });
if (skipped) {
  console.log(`Skipped the signed-in checks: ${skipped}. Set SMOKE_TOKEN to run them (docs/ci.md).`);
  process.exit(0);
}
for (const p of passed) console.log(`ok    ${p}`);
for (const p of problems) console.log(`FAIL  ${p}`);
console.log(`\n${passed.length} passed, ${problems.length} failed (signed in): ${viewer}`);
process.exit(problems.length ? 1 : 0);
