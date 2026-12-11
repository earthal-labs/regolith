import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cdkBin, credentialsEnv, isProfileName, takeProfile } from "../../scripts/lib/cdk.mjs";
import { PYTHON_TOOLS } from "../../scripts/lib/pytools.mjs";

describe("scripts/lib/cdk.mjs", () => {
  it("finds the CDK CLI installed in infra/", () => {
    expect(existsSync(cdkBin)).toBe(true);
  });

  it("takes --profile <name> and --profile=<name> out of the CDK arguments", () => {
    const a = ["deploy", "Regolith", "--profile", "sso-admin", "--parameters", "SiteTitle=x"];
    expect(takeProfile(a)).toBe("sso-admin");
    expect(a).toEqual(["deploy", "Regolith", "--parameters", "SiteTitle=x"]);
    const b = ["diff", "--profile=dev"];
    expect(takeProfile(b)).toBe("dev");
    expect(b).toEqual(["diff"]);
    expect(takeProfile(["deploy"])).toBeUndefined();
  });

  it("accepts profile names and refuses anything a shell would interpret", () => {
    for (const ok of ["default", "mantle", "sso-admin", "org.dev@team+1", "my_profile"]) expect(isProfileName(ok)).toBe(true);
    for (const bad of ["a b", "x&calc", "x|y", "$(id)", "x;y", '"q"', ""]) expect(isProfileName(bad)).toBe(false);
  });

  it("turns export-credentials output into environment variables CDK reads", () => {
    const json = JSON.stringify({ Version: 1, AccessKeyId: "AKIA", SecretAccessKey: "secret", SessionToken: "token", Expiration: "2026-12-09T01:00:00Z" });
    expect(credentialsEnv(json, "us-east-1")).toEqual({
      AWS_ACCESS_KEY_ID: "AKIA",
      AWS_SECRET_ACCESS_KEY: "secret",
      AWS_SESSION_TOKEN: "token",
      AWS_REGION: "us-east-1",
    });
    expect(credentialsEnv(JSON.stringify({ AccessKeyId: "A", SecretAccessKey: "S" }), "")).toEqual({ AWS_ACCESS_KEY_ID: "A", AWS_SECRET_ACCESS_KEY: "S" });
  });

  it("installs in CI the Python tool versions the local check asks for", () => {
    const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
    for (const pin of Object.values(PYTHON_TOOLS)) expect(ci).toContain(pin);
  });
});

describe("regolith-ui pins", () => {
  // The API runs the library's portal engine and the viewer its components: a newer viewer on an older engine saves
  // nothing the older engine doesn't know (the banner shipped that way once).
  it("are the same release in the viewer and the API", () => {
    const pin = (file: string) =>
      (JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")) as { dependencies: Record<string, string> }).dependencies["@earthal-labs/regolith-ui"];
    expect(pin("../package.json")).toBeTruthy();
    expect(pin("../package.json")).toBe(pin("../../viewer/package.json"));
  });
});
