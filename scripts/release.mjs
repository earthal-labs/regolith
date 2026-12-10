#!/usr/bin/env node
// Releases are cut by merging, not by hand: when main's package.json has a version with no tag yet, the Release workflow
// (.github/workflows/release.yml) tags that commit vX.Y.Z and publishes a GitHub release with the CHANGELOG section.
//
//   node scripts/release.mjs check    # in `pnpm check`: the version has a CHANGELOG section (fails the PR otherwise)
//   node scripts/release.mjs version  # prints the version
//   node scripts/release.mjs notes    # prints the CHANGELOG section for the version (the release notes)
import { readFileSync } from "node:fs";
import { changelogSection, releaseProblems } from "./lib/release.mjs";

const version = JSON.parse(readFileSync("package.json", "utf8")).version ?? "0.0.0";
const changelog = readFileSync("CHANGELOG.md", "utf8");

switch (process.argv[2]) {
  case "check": {
    const problems = releaseProblems(version, changelog);
    for (const p of problems) console.error(p);
    if (problems.length) process.exit(1);
    console.log(version === "0.0.0" ? "No release version yet." : `v${version} has release notes.`);
    break;
  }
  case "version":
    console.log(version);
    break;
  case "notes":
    console.log(changelogSection(changelog, version) ?? "");
    break;
  default:
    console.error("Usage: node scripts/release.mjs check|version|notes");
    process.exit(1);
}
