import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, CliCredentialsStackSynthesizer } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RegolithStack } from "../lib/regolith-stack.ts";

// A stand-in for viewer/dist, so the tests don't need a viewer build, and one place for synth output.
const scratch = mkdtempSync(join(tmpdir(), "regolith-test-"));
const viewerDir = join(scratch, "viewer");
mkdirSync(viewerDir);
writeFileSync(join(viewerDir, "index.html"), "<!doctype html><title>test</title>");
let synths = 0;
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function synth(release?: string) {
  const app = new App({ outdir: join(scratch, `cdk.out.${synths++}`) });
  const stack = new RegolithStack(app, "Regolith", {
    viewerDir,
    version: release ?? "dev",
    synthesizer: release ? new CliCredentialsStackSynthesizer({ fileAssetsBucketName: "releases-${AWS::Region}", bucketPrefix: `${release}/` }) : undefined,
  });
  return Template.fromStack(stack);
}

type Resource = { Type: string; Condition?: string; DeletionPolicy?: unknown; UpdateReplacePolicy?: unknown; Properties?: Record<string, unknown> };

describe("RegolithStack", () => {
  let template: Template;
  let json: {
    Transform?: unknown;
    Parameters: Record<string, { Default?: string; AllowedValues?: string[] }>;
    Resources: Record<string, Resource>;
    Outputs: Record<string, unknown>;
  };
  beforeAll(() => {
    template = synth();
    json = template.toJSON() as typeof json;
  });
  const ofType = (type: string) => Object.entries(json.Resources).filter(([, r]) => r.Type === type);

  it("uses the language extensions transform, so DeletionPolicy can follow a parameter", () => {
    expect(json.Transform).toBe("AWS::LanguageExtensions");
  });

  it("keeps the catalog bucket on stack delete by default, and always on replacement", () => {
    expect(json.Parameters.CatalogOnDelete).toMatchObject({ Default: "Retain", AllowedValues: ["Retain", "Delete"] });
    const [[, bucket]] = ofType("AWS::S3::Bucket") as [[string, Resource]];
    expect(bucket.DeletionPolicy).toEqual({ Ref: "CatalogOnDelete" });
    expect(bucket.UpdateReplacePolicy).toBe("Retain");
  });

  it("keeps the catalog bucket private, encrypted and HTTPS-only", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      BucketEncryption: Match.objectLike({}),
      OwnershipControls: { Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }] },
    });
    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Effect: "Deny", Condition: { Bool: { "aws:SecureTransport": "false" } } })]) },
    });
    // Only CloudFront may read it.
    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([Match.objectLike({ Effect: "Allow", Action: "s3:GetObject", Principal: { Service: "cloudfront.amazonaws.com" } })]),
      },
    });
    expect(JSON.stringify(json)).not.toContain("WebsiteConfiguration");
  });

  it("keeps replaced and deleted catalog objects for 30 days, so a bad push can be undone", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      VersioningConfiguration: { Status: "Enabled" },
      LifecycleConfiguration: {
        Rules: Match.arrayWith([Match.objectLike({ NoncurrentVersionExpiration: { NoncurrentDays: 30 }, Status: "Enabled" })]),
      },
    });
  });

  it("sends a Content-Security-Policy with the viewer that only runs the viewer's own scripts", () => {
    const policies = Object.fromEntries(
      ofType("AWS::CloudFront::ResponseHeadersPolicy").map(([id, r]) => [
        id.replace(/[0-9A-F]{8}$/, ""),
        (r.Properties!.ResponseHeadersPolicyConfig as { SecurityHeadersConfig: { ContentSecurityPolicy?: { ContentSecurityPolicy: string } } })
          .SecurityHeadersConfig.ContentSecurityPolicy?.ContentSecurityPolicy,
      ]),
    );
    const directives = Object.fromEntries(
      policies.ViewerHeadersPolicy!.split(";").map((d) => {
        const [name, ...values] = d.trim().split(/\s+/);
        return [name, values];
      }),
    );
    expect(directives["script-src"]).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(directives["object-src"]).toEqual(["'none'"]);
    expect(directives["frame-ancestors"]).toEqual(["'self'"]);
    const distribution = ofType("AWS::CloudFront::Distribution")[0]![1].Properties!.DistributionConfig as {
      DefaultCacheBehavior: { ResponseHeadersPolicyId: { Ref: string } };
    };
    expect(distribution.DefaultCacheBehavior.ResponseHeadersPolicyId.Ref).toMatch(/^ViewerHeadersPolicy/);
    // A file opened straight from catalog/ shares the viewer's origin, so it gets no script at all.
    expect(policies.CatalogHeadersPolicy).toMatch(/default-src 'none'.*sandbox/);
  });

  it("denies CDK's viewer upload function the catalog and every other distribution", () => {
    const denies = ofType("AWS::IAM::Policy")
      .filter(([id]) => id.startsWith("CustomCDKBucketDeployment"))
      .flatMap(([, r]) => (r.Properties!.PolicyDocument as { Statement: { Effect: string; Action: unknown; NotResource?: unknown }[] }).Statement)
      .filter((st) => st.Effect === "Deny");
    expect(denies).toHaveLength(2);
    const text = JSON.stringify(denies);
    expect(text).toContain('"s3:PutObject*"');
    expect(text).toContain('"s3:DeleteObject*"');
    expect(text).toContain('"/viewer/*"');
    expect(text).toContain('"cloudfront:CreateInvalidation"');
    expect(text).toContain('"Ref":"Distribution');
  });

  it("creates the bucket emptier only when CatalogOnDelete is Delete", () => {
    const emptierResources = Object.entries(json.Resources).filter(([id]) => id.startsWith("CatalogEmptier"));
    expect(emptierResources.map(([, r]) => r.Type).sort()).toEqual(
      ["AWS::IAM::Policy", "AWS::IAM::Role", "AWS::Lambda::Function", "AWS::Logs::LogGroup", "Custom::CatalogEmptier"].sort(),
    );
    for (const [, r] of emptierResources) expect(r.Condition).toBe("DeleteCatalogOnStackDelete");
    template.hasCondition("DeleteCatalogOnStackDelete", { "Fn::Equals": [{ Ref: "CatalogOnDelete" }, "Delete"] });
  });

  it("fits the emptier's inline code inside CloudFormation's 4 KB ZipFile limit", () => {
    const fn = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("CatalogEmptier"))![1];
    const code = (fn.Properties!.Code as { ZipFile: string }).ZipFile;
    expect(code).toContain("def handler");
    expect(Buffer.byteLength(code)).toBeLessThan(4096);
  });

  it("lets nothing but the catalog bucket outlive the stack", () => {
    for (const [id, r] of Object.entries(json.Resources)) {
      if (r.Type === "AWS::S3::Bucket") continue;
      expect([undefined, "Delete"], `${id} would be left behind`).toContain(r.DeletionPolicy);
    }
    // Lambda log groups are created by the stack (not left to Lambda), so they go with it.
    expect(ofType("AWS::Logs::LogGroup")).toHaveLength(2);
    for (const [, fn] of ofType("AWS::Lambda::Function")) expect(fn.Properties!.LoggingConfig).toBeDefined();
  });

  it("serves the viewer at / and the catalog at /catalog/* through Origin Access Control", () => {
    template.resourceCountIs("AWS::CloudFront::OriginAccessControl", 1);
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: "index.html",
        PriceClass: { Ref: "PriceClass" },
        Origins: Match.arrayWith([Match.objectLike({ OriginPath: "/viewer", OriginAccessControlId: Match.anyValue() })]),
        DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: "redirect-to-https" }),
        CacheBehaviors: [
          Match.objectLike({ PathPattern: "/catalog/*.json", ViewerProtocolPolicy: "redirect-to-https", AllowedMethods: ["GET", "HEAD", "OPTIONS"] }),
          Match.objectLike({ PathPattern: "/catalog/*items.parquet", ViewerProtocolPolicy: "redirect-to-https", AllowedMethods: ["GET", "HEAD", "OPTIONS"] }),
          Match.objectLike({ PathPattern: "/catalog/*", ViewerProtocolPolicy: "redirect-to-https", AllowedMethods: ["GET", "HEAD", "OPTIONS"] }),
        ],
      }),
    });
  });

  it("allows cross-origin range reads of the catalog", () => {
    template.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
      ResponseHeadersPolicyConfig: Match.objectLike({
        CorsConfig: Match.objectLike({
          AccessControlAllowOrigins: { Items: ["*"] },
          AccessControlExposeHeaders: { Items: Match.arrayWith(["Content-Range", "Accept-Ranges"]) },
        }),
      }),
    });
  });

  it("names CloudFront policies after the deployed stack and region, so several stacks fit in one account", () => {
    const names = [
      ...ofType("AWS::CloudFront::CachePolicy").map(([, r]) => (r.Properties!.CachePolicyConfig as { Name: unknown }).Name),
      ...ofType("AWS::CloudFront::ResponseHeadersPolicy").map(([, r]) => (r.Properties!.ResponseHeadersPolicyConfig as { Name: unknown }).Name),
      ...ofType("AWS::CloudFront::OriginAccessControl").map(([, r]) => (r.Properties!.OriginAccessControlConfig as { Name: unknown }).Name),
    ];
    expect(names).toHaveLength(5);
    for (const name of names) {
      expect(JSON.stringify(name)).toContain('"AWS::StackName"');
      expect(JSON.stringify(name)).toContain('"AWS::Region"');
    }
  });

  it("deploys the viewer under viewer/ with a config.json, and cleans it up on delete", () => {
    template.hasResourceProperties("Custom::CDKBucketDeployment", {
      DestinationBucketKeyPrefix: "viewer/",
      Prune: true,
      RetainOnDelete: false,
      DistributionPaths: ["/*"],
    });
  });

  it("caches catalog JSON briefly and data files for a day, both honouring Cache-Control", () => {
    const policies = Object.fromEntries(
      ofType("AWS::CloudFront::CachePolicy").map(([id, r]) => [id.replace(/[0-9A-F]{8}$/, ""), r.Properties!.CachePolicyConfig as Record<string, number>]),
    );
    expect(policies.CatalogJsonCachePolicy).toMatchObject({ DefaultTTL: 60, MinTTL: 0, MaxTTL: 3600 });
    expect(policies.CatalogCachePolicy).toMatchObject({ DefaultTTL: 86400, MinTTL: 0 });
    const behaviors = (
      Object.values(json.Resources).find((r) => r.Type === "AWS::CloudFront::Distribution")!.Properties!.DistributionConfig as {
        CacheBehaviors: { PathPattern: string; CachePolicyId: { Ref: string } }[];
      }
    ).CacheBehaviors;
    expect(behaviors.map((b) => b.PathPattern)).toEqual(["/catalog/*.json", "/catalog/*items.parquet", "/catalog/*"]);
    expect(behaviors[0]!.CachePolicyId.Ref).toMatch(/^CatalogJsonCachePolicy/);
    // Portolan rewrites items.parquet in place on every push, so it must not get the data files' day-long cache.
    expect(behaviors[1]!.CachePolicyId.Ref).toMatch(/^CatalogJsonCachePolicy/);
    expect(behaviors[2]!.CachePolicyId.Ref).toMatch(/^CatalogCachePolicy/);
  });

  it("creates the writer role only when WriterPrincipal is set, scoped to catalog/ and this distribution", () => {
    template.hasCondition("HasWriter", { "Fn::Not": [{ "Fn::Equals": [{ Ref: "WriterPrincipal" }, ""] }] });
    const writer = Object.entries(json.Resources).filter(([id]) => id.startsWith("Writer"));
    expect(writer.map(([, r]) => r.Type).sort()).toEqual(["AWS::IAM::Policy", "AWS::IAM::Role"]);
    for (const [, r] of writer) expect(r.Condition).toBe("HasWriter");
    const [, role] = writer.find(([, r]) => r.Type === "AWS::IAM::Role")!;
    expect(JSON.stringify(role.Properties!.AssumeRolePolicyDocument)).toContain('{"AWS":{"Ref":"WriterPrincipal"}}');
    const [, policy] = writer.find(([, r]) => r.Type === "AWS::IAM::Policy")!;
    const statements = (policy.Properties!.PolicyDocument as { Statement: { Action: string | string[]; Resource: unknown }[] }).Statement;
    const text = JSON.stringify(statements);
    expect(text).toContain('"/catalog/*"');
    expect(text).not.toContain('"/*"');
    expect(text).not.toMatch(/"s3:\*"|"cloudfront:\*"/);
    expect(text).toContain("cloudfront:CreateInvalidation");
    expect(text).toContain('"s3:prefix":["catalog","catalog/*"]');
  });

  it("outputs what a person needs after launch", () => {
    expect(Object.keys(json.Outputs).sort()).toEqual([
      "CatalogBucketName",
      "CatalogUrl",
      "DistributionId",
      "PortalUrl",
      "PublishCommand",
      "ViewerUrl",
      "WriterRoleArn",
    ]);
  });

  it("synthesizes a quick-create template for a release: no bootstrap, assets from the release bucket", () => {
    const release = synth("v9.9.9").toJSON() as { Parameters: Record<string, unknown>; Rules?: unknown };
    expect(Object.keys(release.Parameters).sort()).toEqual(["CatalogOnDelete", "PriceClass", "SiteTitle", "WriterPrincipal"]);
    expect(release.Rules).toBeUndefined();
    const text = JSON.stringify(release);
    expect(text).toContain("releases-${AWS::Region}");
    expect(text).toContain("v9.9.9/");
    expect(text).not.toContain("cdk-hnb659fds");
  });
});

describe("catalog_emptier.py", () => {
  it("is the file the stack inlines", () => {
    const src = readFileSync(new URL("../lib/catalog_emptier.py", import.meta.url), "utf8");
    const fn = Object.values((synth().toJSON() as { Resources: Record<string, Resource> }).Resources).find(
      (r) => r.Type === "AWS::Lambda::Function" && JSON.stringify(r.Properties).includes("ZipFile"),
    )!;
    expect((fn.Properties!.Code as { ZipFile: string }).ZipFile).toBe(src);
  });
});
