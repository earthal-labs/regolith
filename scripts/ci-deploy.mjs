#!/usr/bin/env node
// Deploys one Regolith stack from GitHub Actions (.github/workflows/deploy.yml): builds the viewer, runs `cdk deploy` without
// prompts, and writes the stack's outputs to cdk-outputs.json for the smoke test.
//
//   node scripts/ci-deploy.mjs RegolithStaging   # the staging stack: throwaway catalog, CI may write the sample into it
//   node scripts/ci-deploy.mjs Regolith          # the live stack: every parameter keeps the value it already has
//
// Credentials come from the environment (the workflow's OIDC role). Locally, use `pnpm stack:deploy` instead.
import { spawnSync } from "node:child_process";
import { stagingParameters } from "./lib/ci.mjs";

const stack = process.argv[2];
if (!stack || !/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(stack)) {
  console.error("Usage: node scripts/ci-deploy.mjs <StackName>");
  process.exit(1);
}

function run(command, args) {
  // Parameter values stay out of the log (this repository's Actions logs are public).
  console.log(`> ${command} ${args.map((a, i) => (args[i - 1] === "--parameters" ? a.replace(/=.*/, "=***") : a)).join(" ")}`);
  const r = spawnSync(command, args, { stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const parameters = stack === "Regolith" ? [] : stagingParameters(process.env);
run("pnpm", ["--filter", "viewer", "build"]);
run(process.execPath, [
  "scripts/cdk.mjs",
  "deploy",
  "Regolith",
  "-c",
  `stackName=${stack}`,
  // Organization > Deployment names the commit a deploy of main runs.
  ...(/^[0-9a-f]{7,40}$/.test(process.env.GITHUB_SHA ?? "") ? ["-c", `build=main-${process.env.GITHUB_SHA.slice(0, 7)}`] : []),
  "--require-approval",
  "never",
  "--progress",
  "events",
  "--outputs-file",
  "../cdk-outputs.json",
  ...parameters.flatMap((p) => ["--parameters", p]),
]);
