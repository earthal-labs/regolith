import { describe, expect, it } from "vitest";
import { credentialsEnv, takeProfile } from "../../scripts/lib/aws-env.mjs";

describe("scripts/cdk.mjs helpers", () => {
  it("takes --profile <name> and --profile=<name> out of the CDK arguments", () => {
    const a = ["deploy", "Regolith", "--profile", "sso-admin", "--parameters", "SiteTitle=x"];
    expect(takeProfile(a)).toBe("sso-admin");
    expect(a).toEqual(["deploy", "Regolith", "--parameters", "SiteTitle=x"]);
    const b = ["diff", "--profile=dev"];
    expect(takeProfile(b)).toBe("dev");
    expect(b).toEqual(["diff"]);
    expect(takeProfile(["deploy"])).toBeUndefined();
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
});
