// Release helpers shared by scripts/release.mjs and its tests. A release is a merged change that bumps package.json's
// version and adds a matching "## [x.y.z] - date" section to CHANGELOG.md (Keep a Changelog).

/** The notes under "## [version]" in a Keep a Changelog file, without the heading; undefined when there is no section. */
export function changelogSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const escaped = version.replace(/[.+]/g, "\\$&");
  const start = lines.findIndex((l) => new RegExp(`^## \\[?v?${escaped}\\]?(\\s|$)`).test(l));
  if (start < 0) return undefined;
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  const body = lines.slice(start + 1, end < 0 ? undefined : end);
  // Drop link reference definitions ("[#12]: https://...") that sit at the bottom of the last section.
  return body
    .filter((l) => !/^\[[^\]]+\]:\s/.test(l))
    .join("\n")
    .trim();
}

/** Problems that would stop this version from being released. "0.0.0" means "not released yet" and is never tagged. */
export function releaseProblems(version, changelog) {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) return [`package.json version "${version}" isn't x.y.z.`];
  if (version === "0.0.0") return [];
  const notes = changelogSection(changelog, version);
  if (notes === undefined) return [`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" section for package.json's version.`];
  if (!notes) return [`CHANGELOG.md's section for ${version} is empty.`];
  return [];
}
