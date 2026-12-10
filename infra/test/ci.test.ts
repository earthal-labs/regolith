import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stackOutputs, stagingParameters } from "../../scripts/lib/ci.mjs";
import { authorizeUrl, badResponse, pageAssets, problemsFromBrowser } from "../../scripts/lib/smoke.mjs";
import { changelogSection, releaseProblems } from "../../scripts/lib/release.mjs";

describe("CI deploy", () => {
  it("gives the staging stack a throwaway catalog the deploy role may seed, and leaves the rest to earlier deploys", () => {
    expect(stagingParameters({})).toEqual(["CatalogOnDelete=Delete", "SiteTitle=Regolith staging"]);
    expect(stagingParameters({ ADMIN_EMAIL: "a@example.org", DEPLOY_ROLE_ARN: "arn:aws:iam::1:role/d" })).toEqual([
      "CatalogOnDelete=Delete",
      "SiteTitle=Regolith staging",
      "AdminEmail=a@example.org",
      "WriterPrincipal=arn:aws:iam::1:role/d",
    ]);
  });

  it("reads the one stack's outputs from cdk's outputs file", () => {
    expect(stackOutputs(JSON.stringify({ RegolithStaging: { ViewerUrl: "https://d1/" } }))).toEqual({ ViewerUrl: "https://d1/" });
    expect(() => stackOutputs("{}")).toThrow(/one stack/);
  });

  it("only trusts GitHub Actions runs on main (no pull requests, branches or forks)", () => {
    const template = readFileSync(new URL("../bootstrap/github-deploy.yaml", import.meta.url), "utf8");
    const subjects = [...template.matchAll(/- !Sub (repo:\S+)/g)].map((m) => m[1]);
    expect(subjects).toEqual([
      "repo:${GitHubOwner}/${GitHubRepo}:ref:refs/heads/main",
      "repo:${GitHubOwner}@${GitHubOwnerId}/${GitHubRepo}@${GitHubRepoId}:ref:refs/heads/main",
    ]);
    expect(template).toMatch(
      /StringEquals:\n\s+token\.actions\.githubusercontent\.com:aud: sts\.amazonaws\.com\n(\s+#.*\n)*\s+token\.actions\.githubusercontent\.com:sub:/,
    );
    expect(template).not.toMatch(/StringLike/);
  });
});

describe("smoke test helpers", () => {
  it("lists the same-origin scripts and stylesheets a page loads", () => {
    const html = `<script type="module" crossorigin src="/assets/index-1.js"></script>
      <link rel="modulepreload" crossorigin href="./assets/maplibre-2.js"><link rel="stylesheet" href="assets/a.css">
      <link rel="preconnect" href="https://tiles.example.org"><script src="https://elsewhere.example/x.js"></script>`;
    expect(pageAssets(html, "https://d1.cloudfront.net/portal.html")).toEqual([
      "https://d1.cloudfront.net/assets/index-1.js",
      "https://d1.cloudfront.net/assets/maplibre-2.js",
      "https://d1.cloudfront.net/assets/a.css",
    ]);
  });

  it("asks the provider about this stack's own redirect, with PKCE like the viewer", () => {
    const url = new URL(authorizeUrl("https://auth.example/oauth2/authorize", { clientId: "abc" }, "https://d1/add.html"));
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: "abc",
      redirect_uri: "https://d1/add.html",
      code_challenge_method: "S256",
    });
  });

  it("counts script errors, CSP blocks and failed requests, judging requests by their URL", () => {
    expect(
      problemsFromBrowser([
        { kind: "console", text: "Failed to load resource: the server responded with a status of 401 ()" },
        { kind: "console", text: "CSP blocked https://x (connect-src)" },
        { kind: "pageerror", text: "boom" },
        { kind: "response", text: "500 https://d1/api/maps" },
      ]),
    ).toEqual(["console error: CSP blocked https://x (connect-src)", "uncaught error: boom", "request failed: 500 https://d1/api/maps"]);
  });

  it("expects a signed-out visitor's 401 from the API and an empty stack's missing catalog, nothing else", () => {
    const o = "https://d1.cloudfront.net";
    expect(badResponse(401, `${o}/api/portal/me`, o)).toBe(false);
    expect(badResponse(404, `${o}/catalog/catalog.json`, o)).toBe(false);
    expect(badResponse(200, `${o}/assets/a.js`, o)).toBe(false);
    expect(badResponse(404, "https://tiles.example/x.png", o)).toBe(false);
    expect(badResponse(404, `${o}/assets/a.js`, o)).toBe(true);
    expect(badResponse(403, `${o}/api/maps`, o)).toBe(true);
    expect(badResponse(500, `${o}/api/session`, o)).toBe(true);
    expect(badResponse(401, `${o}/catalog/catalog.json`, o)).toBe(true);
  });
});

describe("releases", () => {
  it("takes a version's CHANGELOG section and refuses a bump without one", () => {
    const changelog = "# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-12-10\n\n- First.\n\n[#1]: https://example.org/1\n";
    expect(changelogSection(changelog, "0.1.0")).toBe("- First.");
    expect(releaseProblems("0.1.0", changelog)).toEqual([]);
    expect(releaseProblems("0.2.0", changelog)).toHaveLength(1);
    expect(releaseProblems("0.0.0", changelog)).toEqual([]);
  });
});
