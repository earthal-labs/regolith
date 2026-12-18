import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, CliCredentialsStackSynthesizer } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RegolithStack } from "../lib/regolith-stack.ts";

// A stand-in for viewer/dist, so the tests don't need a viewer build, and one place for synth output.
const scratch = mkdtempSync(join(tmpdir(), "regolith-test-"));
const viewerDir = join(scratch, "viewer");
mkdirSync(viewerDir);
writeFileSync(join(viewerDir, "index.html"), "<!doctype html><title>test</title>");
let synths = 0;
// Each synth bundles the API function with esbuild: several seconds on a busy CI runner, past vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function synth(release?: string, build?: string) {
  const app = new App({ outdir: join(scratch, `cdk.out.${synths++}`) });
  const stack = new RegolithStack(app, "Regolith", {
    viewerDir,
    version: release ?? "dev",
    build,
    ingestImage: release ? `ghcr.io/earthal-labs/regolith-ingest:${release}` : "build",
    synthesizer: release ? new CliCredentialsStackSynthesizer({ fileAssetsBucketName: "releases-${AWS::Region}", bucketPrefix: `${release}/` }) : undefined,
  });
  return Template.fromStack(stack);
}

type Resource = { Type: string; Condition?: string; DeletionPolicy?: unknown; UpdateReplacePolicy?: unknown; Properties?: Record<string, unknown> };

describe("the version a deploy reports", () => {
  it("names a deploy of main by its commit on Deployment, while resource tags keep the release", () => {
    const resources = (synth(undefined, "main-abc1234").toJSON() as { Resources: Record<string, Resource> }).Resources;
    const api = Object.values(resources).find(
      (r) => r.Type === "AWS::Lambda::Function" && JSON.stringify(r.Properties?.Environment ?? {}).includes("REGOLITH_VERSION"),
    )!;
    expect((api.Properties!.Environment as { Variables: Record<string, unknown> }).Variables.REGOLITH_VERSION).toBe("main-abc1234");
    const bucket = Object.entries(resources).find(([id]) => id.startsWith("CatalogBucket"))![1];
    const tags = bucket.Properties!.Tags as { Key: string; Value: unknown }[];
    expect(tags.find((t) => t.Key === "regolith:version")?.Value).toBe("dev");
  });
});

describe("RegolithStack", () => {
  let template: Template;
  let json: {
    Transform?: unknown;
    Parameters: Record<string, { Default?: string; AllowedValues?: string[] }>;
    Resources: Record<string, Resource>;
    Outputs: Record<string, unknown>;
    Conditions: Record<string, unknown>;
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
    // Browser features the viewer never uses are switched off; location and full screen stay for the map's buttons.
    const viewerPolicy = ofType("AWS::CloudFront::ResponseHeadersPolicy").find(([id]) => id.startsWith("ViewerHeadersPolicy"))![1].Properties!
      .ResponseHeadersPolicyConfig as { CustomHeadersConfig: { Items: { Header: string; Value: string }[] } };
    const permissions = viewerPolicy.CustomHeadersConfig.Items.find((h) => h.Header === "Permissions-Policy")?.Value ?? "";
    expect(permissions).toContain("camera=()");
    expect(permissions).toContain("geolocation=(self)");
    const distribution = ofType("AWS::CloudFront::Distribution")[0]![1].Properties!.DistributionConfig as {
      DefaultCacheBehavior: { ResponseHeadersPolicyId: { Ref: string } };
    };
    expect(distribution.DefaultCacheBehavior.ResponseHeadersPolicyId.Ref).toMatch(/^ViewerHeadersPolicy/);
    // A file opened straight from catalog/ shares the viewer's origin, so it gets no script at all.
    expect(policies.CatalogHeadersPolicy).toMatch(/default-src 'none'.*sandbox/);
    expect(policies.CatalogJsonHeadersPolicy).toMatch(/default-src 'none'.*sandbox/);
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

  it("always has the catalog emptier, told the CatalogOnDelete choice, and runs it after the website uploads", () => {
    const emptierResources = Object.entries(json.Resources).filter(([id]) => id.startsWith("CatalogEmptier"));
    expect(emptierResources.map(([, r]) => r.Type).sort()).toEqual(
      ["AWS::IAM::Policy", "AWS::IAM::Role", "AWS::Lambda::Function", "AWS::Logs::LogGroup", "Custom::CatalogEmptier"].sort(),
    );
    // Only made with the stack's own bucket: your own bucket (OwnCatalogBucket) is never emptied.
    for (const [, r] of emptierResources) expect(r.Condition).toBe("MakeCatalogBucket");
    const [emptierId, emptier] = emptierResources.find(([, r]) => r.Type === "Custom::CatalogEmptier")!;
    expect(emptier.Properties!.OnDelete).toEqual({ Ref: "CatalogOnDelete" });
    // Delete-time order: anything that touches the bucket while being deleted must depend on the emptier, which may
    // remove the bucket (Delete site). The website uploads clean viewer/; the bucket policy is deleted from the bucket.
    // A wait is a DependsOn, or a Ref in the uploads' metadata (inside an If, as the emptier is conditional).
    const metaRefs = (r: object) => [...JSON.stringify((r as { Metadata?: unknown }).Metadata ?? {}).matchAll(/"Ref":"([A-Za-z0-9]+)"/g)].map((m) => m[1]!);
    const dependsOn = (r: object) => ([] as string[]).concat((r as { DependsOn?: string | string[] }).DependsOn ?? [], metaRefs(r));
    const uploads = ofType("Custom::CDKBucketDeployment");
    expect(uploads).toHaveLength(2);
    const reaches = (id: string, seen = new Set<string>()): boolean =>
      dependsOn(json.Resources[id]).some((d) => d === emptierId || (!seen.has(d) && (seen.add(d), reaches(d, seen))));
    for (const [id] of uploads) expect(reaches(id), `${id} must be deleted before the emptier runs`).toBe(true);
    const [policyId] = ofType("AWS::S3::BucketPolicy").find(([, r]) => JSON.stringify(r.Properties!.Bucket).includes("CatalogBucket"))!;
    expect(reaches(policyId)).toBe(true);
  });

  it("uses your own bucket in place of the stack's everywhere, at install only", () => {
    const BUCKET = Object.keys(json.Resources).find((id) => json.Resources[id]!.Type === "AWS::S3::Bucket" && id.startsWith("CatalogBucket"))!;
    expect(json.Resources[BUCKET]!.Condition).toBe("MakeCatalogBucket");
    // Every mention of the stack's bucket outside resources made only with it sits in an If on the own-bucket choice.
    const unguarded: string[] = [];
    const walk = (node: unknown, where: string, guarded: boolean): void => {
      if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${where}[${i}]`, guarded));
      if (!node || typeof node !== "object") return;
      const o = node as Record<string, unknown>;
      if ((o.Ref === BUCKET || (Array.isArray(o["Fn::GetAtt"]) && o["Fn::GetAtt"][0] === BUCKET)) && !guarded) unguarded.push(where);
      for (const [k, v] of Object.entries(o)) {
        const ifOwn = k === "Fn::If" && Array.isArray(v) && ["UseOwnCatalogBucket", "MakeCatalogBucket"].includes(v[0] as string);
        walk(v, `${where}.${k}`, guarded || ifOwn);
      }
    };
    for (const [id, r] of Object.entries(json.Resources)) if (r.Condition !== "MakeCatalogBucket") walk(r, id, false);
    walk((json as { Outputs?: unknown }).Outputs, "Outputs", false);
    expect(unguarded).toEqual([]);
    // Your own bucket: set up by a check that runs at install only, with a policy of its own.
    const setup = ofType("Custom::OwnCatalogBucket");
    expect(setup).toHaveLength(1);
    expect(setup[0]![1].Condition).toBe("UseOwnCatalogBucket");
    const own = ofType("AWS::S3::BucketPolicy").find(([id]) => id.startsWith("OwnCatalogBucketPolicy"))!;
    expect(own[1].Condition).toBe("UseOwnCatalogBucket");
    expect(JSON.stringify(own[1].Properties)).toContain("cloudfront.amazonaws.com");
    expect(JSON.stringify(own[1].Properties)).toContain("aws:SecureTransport");
    // Inline code: CloudFormation's ZipFile takes at most 4096 characters.
    const fn = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("OwnCatalogBucketSetup"))![1];
    expect((fn.Properties!.Code as { ZipFile: string }).ZipFile.length).toBeLessThanOrEqual(4096);
  });

  it("fits the emptier's inline code inside CloudFormation's 4 KB ZipFile limit", () => {
    const fn = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("CatalogEmptier"))![1];
    const code = (fn.Properties!.Code as { ZipFile: string }).ZipFile;
    expect(code).toContain("def handler");
    expect(Buffer.byteLength(code)).toBeLessThan(4096);
  });

  it("gives the site remover's key group and public key actions the only resource IAM matches them on", () => {
    const [, role] = ofType("AWS::IAM::Role").find(([id]) => id.startsWith("AddDataSiteRemoverRole"))!;
    const statements = (role.Properties!.Policies as { PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] } }[]).flatMap(
      (p) => p.PolicyDocument.Statement,
    );
    for (const action of ["cloudfront:DeleteKeyGroup", "cloudfront:DeletePublicKey"]) {
      const st = statements.find((x) => ([] as string[]).concat(x.Action).includes(action));
      expect(st?.Resource, action).toBe("*");
    }
  });

  it("lets nothing but the catalog bucket and the site remover role outlive the stack", () => {
    for (const [id, r] of Object.entries(json.Resources)) {
      if (r.Type === "AWS::S3::Bucket") continue;
      // Delete site's CloudFormation role: it can't delete itself, so it is kept (and has its permissions inline, so
      // none of them are deleted while it is still working). Nothing else may join it.
      if (id.startsWith("AddDataSiteRemoverRole")) {
        expect(r.DeletionPolicy).toBe("Retain");
        expect(r.Properties!.Policies).toBeDefined();
        expect(ofType("AWS::IAM::Policy").some(([, p]) => JSON.stringify(p.Properties!.Roles).includes(id))).toBe(false);
        continue;
      }
      expect([undefined, "Delete"], `${id} would be left behind`).toContain(r.DeletionPolicy);
    }
    // Log groups are created by the stack (not left to Lambda or ECS), so they go with it: one per Lambda (catalog
    // emptier, work-bucket emptier, viewer upload, API, Delete site, own-bucket setup) and the ingest task's.
    expect(ofType("AWS::Logs::LogGroup")).toHaveLength(8);
    for (const [, fn] of ofType("AWS::Lambda::Function")) expect(fn.Properties!.LoggingConfig).toBeDefined();
    for (const [, task] of ofType("AWS::ECS::TaskDefinition")) {
      const defs = task.Properties!.ContainerDefinitions as { LogConfiguration: { Options: Record<string, unknown> } }[];
      for (const d of defs) expect(JSON.stringify(d.LogConfiguration.Options["awslogs-group"])).toContain("IngestLogs");
    }
    // The only bucket kept is the catalog; the work bucket (uploads, job records) is emptied and deleted.
    const buckets = ofType("AWS::S3::Bucket");
    expect(buckets.map(([, r]) => r.DeletionPolicy).sort()).toEqual(["Delete", { Ref: "CatalogOnDelete" }].sort());
  });

  it("lets each function write only to its own log group, so one still running during a delete can't make it again", () => {
    const lambdaRoles = ofType("AWS::IAM::Role").filter(([, r]) => JSON.stringify(r.Properties!.AssumeRolePolicyDocument).includes("lambda.amazonaws.com"));
    expect(lambdaRoles).toHaveLength(7);
    for (const [id, role] of lambdaRoles) {
      expect(role.Properties!.ManagedPolicyArns, `${id} has a managed policy`).toBeUndefined();
      const policies = ofType("AWS::IAM::Policy").filter(([, p]) => JSON.stringify(p.Properties!.Roles).includes(id));
      const logStatements = policies
        .flatMap(([, p]) => (p.Properties!.PolicyDocument as { Statement: { Action: unknown; Resource: unknown }[] }).Statement)
        .filter((st) => JSON.stringify(st.Action).includes("logs:"));
      expect(logStatements, `${id} can't write logs`).toHaveLength(1);
      expect(logStatements[0].Action).toEqual(["logs:CreateLogStream", "logs:PutLogEvents"]);
      expect(JSON.stringify(logStatements[0].Resource)).toMatch(/Logs[0-9A-F]{8}","Arn"/);
    }
    expect(JSON.stringify(json.Resources)).not.toContain("logs:CreateLogGroup");
    expect(JSON.stringify(json.Resources)).not.toContain("AWSLambdaBasicExecutionRole");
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
          Match.objectLike({ PathPattern: "/catalog/*catalog.json", ViewerProtocolPolicy: "redirect-to-https", AllowedMethods: ["GET", "HEAD", "OPTIONS"] }),
          Match.objectLike({ PathPattern: "/catalog/*.json", ViewerProtocolPolicy: "redirect-to-https", AllowedMethods: ["GET", "HEAD", "OPTIONS"] }),
          Match.objectLike({ PathPattern: "/catalog/*items.parquet", ViewerProtocolPolicy: "redirect-to-https", AllowedMethods: ["GET", "HEAD", "OPTIONS"] }),
          Match.objectLike({ PathPattern: "/catalog/*", ViewerProtocolPolicy: "redirect-to-https", AllowedMethods: ["GET", "HEAD", "OPTIONS"] }),
          // The organization's own basemap files, for everyone (Organization > Site > Basemaps).
          Match.objectLike({ PathPattern: "/basemaps/*", ViewerProtocolPolicy: "redirect-to-https", AllowedMethods: ["GET", "HEAD", "OPTIONS"] }),
          Match.objectLike({ PathPattern: "/restricted/*.json", TrustedKeyGroups: [{ Ref: Match.stringLikeRegexp("CookieKeyGroup") }] }),
          Match.objectLike({ PathPattern: "/restricted/*items.parquet", TrustedKeyGroups: [{ Ref: Match.stringLikeRegexp("CookieKeyGroup") }] }),
          Match.objectLike({ PathPattern: "/restricted/*", TrustedKeyGroups: [{ Ref: Match.stringLikeRegexp("CookieKeyGroup") }] }),
          Match.objectLike({ PathPattern: "/api/*", ViewerProtocolPolicy: "https-only" }),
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
      ...ofType("AWS::CloudFront::PublicKey").map(([, r]) => (r.Properties!.PublicKeyConfig as { Name: unknown }).Name),
      ...ofType("AWS::CloudFront::KeyGroup").map(([, r]) => (r.Properties!.KeyGroupConfig as { Name: unknown }).Name),
    ];
    expect(names).toHaveLength(10);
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

  it("lets browsers keep hashed scripts a year and check pages each visit, uploading scripts before the pages", () => {
    const uploads = Object.fromEntries(ofType("Custom::CDKBucketDeployment").map(([id, r]) => [id.replace(/[0-9A-F]{8}$/, ""), { id, r }]));
    const assets = uploads.ViewerAssetsCustomResource512MiB!;
    const pages = uploads.ViewerCustomResource512MiB!;
    expect(assets.r.Properties).toMatchObject({
      Include: ["assets/*"],
      Exclude: ["*"],
      SystemMetadata: { "cache-control": "public, max-age=31536000, immutable" },
    });
    expect(pages.r.Properties).toMatchObject({ Exclude: ["assets/*"], SystemMetadata: { "cache-control": "public, max-age=0, s-maxage=3600" } });
    // Each prunes only its own files, and the pages (which name the scripts) go up last.
    expect((pages.r as Resource & { DependsOn?: string[] }).DependsOn).toContain(assets.id);
  });

  it("keeps a web ACL attached outside the stack (a CloudFront pricing plan) when WebAclArn names it", () => {
    const config = (Object.values(json.Resources).find((r) => r.Type === "AWS::CloudFront::Distribution")!.Properties!.DistributionConfig ?? {}) as Record<
      string,
      unknown
    >;
    expect(config.WebACLId).toEqual({ "Fn::If": ["HasWebAcl", { Ref: "WebAclArn" }, { Ref: "AWS::NoValue" }] });
    const pattern = new RegExp((json.Parameters.WebAclArn as unknown as { AllowedPattern: string }).AllowedPattern);
    expect(pattern.test("")).toBe(true);
    expect(pattern.test("arn:aws:wafv2:us-east-1:123456789012:global/webacl/CreatedByCloudFront-abc/0f1e2d3c-aaaa-bbbb-cccc-0123456789ab")).toBe(true);
    // Regional web ACLs can't be attached to CloudFront.
    expect(pattern.test("arn:aws:wafv2:eu-west-1:123456789012:regional/webacl/x/0f1e")).toBe(false);
  });

  it("serves your own domain with your certificate only when DomainName is set, and checks the pair", () => {
    const config = (Object.values(json.Resources).find((r) => r.Type === "AWS::CloudFront::Distribution")!.Properties!.DistributionConfig ?? {}) as Record<
      string,
      unknown
    >;
    expect(config.Aliases).toEqual({ "Fn::If": ["HasDomain", [{ Ref: "DomainName" }], { Ref: "AWS::NoValue" }] });
    expect(config.ViewerCertificate).toEqual({
      "Fn::If": [
        "HasDomain",
        { AcmCertificateArn: { Ref: "CertificateArn" }, SslSupportMethod: "sni-only", MinimumProtocolVersion: "TLSv1.2_2021" },
        { Ref: "AWS::NoValue" },
      ],
    });
    expect(json.Parameters.DomainName).toMatchObject({ Default: "" });
    // Sign-in may return to either address, and uploads may come from either.
    template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      CallbackURLs: { "Fn::If": ["HasDomain", Match.arrayWith([{ "Fn::Join": ["", ["https://", { Ref: "DomainName" }, "/portal.html"]] }]), Match.anyValue()] },
    });
    const allowed = /^(arn:aws[a-z-]*:acm:us-east-1:\d{12}:certificate\/[0-9a-f-]+)?$/;
    const pattern = new RegExp((json.Parameters.CertificateArn as { AllowedPattern: string }).AllowedPattern);
    expect(pattern.test("arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-aaaa-bbbb-cccc-0123456789ab")).toBe(true);
    // CloudFront only takes certificates from us-east-1.
    expect(pattern.test("arn:aws:acm:eu-west-1:123456789012:certificate/0f1e2d3c-aaaa-bbbb-cccc-0123456789ab")).toBe(false);
    expect(pattern.source).toBe(allowed.source);
    const domain = new RegExp((json.Parameters.DomainName as { AllowedPattern: string }).AllowedPattern);
    expect(["", "maps.example.org", "data.city-of-x.gov"].every((d) => domain.test(d))).toBe(true);
    expect(["https://maps.example.org", "Maps.Example.org", "maps", "maps.example.org/"].some((d) => domain.test(d))).toBe(false);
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
    expect(behaviors.map((b) => b.PathPattern)).toEqual([
      "/catalog/*catalog.json",
      "/catalog/*.json",
      "/catalog/*items.parquet",
      "/catalog/*",
      "/basemaps/*",
      "/restricted/*.json",
      "/restricted/*items.parquet",
      "/restricted/*",
      "/api/*",
    ]);
    // Catalog documents come from the API, listed for the visitor (docs/sharing.md); it must come before *.json.
    expect(behaviors[0]!.CachePolicyId.Ref).toMatch(/^CatalogListingCachePolicy/);
    expect(behaviors[1]!.CachePolicyId.Ref).toMatch(/^CatalogJsonCachePolicy/);
    // Portolan rewrites items.parquet in place on every push, so it must not get the data files' day-long cache.
    expect(behaviors[2]!.CachePolicyId.Ref).toMatch(/^CatalogJsonCachePolicy/);
    expect(behaviors[3]!.CachePolicyId.Ref).toMatch(/^CatalogCachePolicy/);
    expect(behaviors[4]!.CachePolicyId.Ref).toMatch(/^CatalogCachePolicy/);
  });

  it("tells browsers to revalidate catalog JSON, so a reload shows an item edit at once, and to keep data files an hour", () => {
    const headers = Object.fromEntries(
      ofType("AWS::CloudFront::ResponseHeadersPolicy").map(([id, r]) => [
        id.replace(/[0-9A-F]{8}$/, ""),
        (r.Properties!.ResponseHeadersPolicyConfig as { CustomHeadersConfig?: { Items: { Header: string; Value: string; Override: boolean }[] } })
          .CustomHeadersConfig?.Items,
      ]),
    );
    const ranges = { Header: "Accept-Ranges", Value: "bytes", Override: false };
    expect(headers.CatalogJsonHeadersPolicy).toEqual([ranges, { Header: "Cache-Control", Value: "no-cache", Override: true }]);
    // Data files and thumbnails: an hour in the browser, unless uploaded with their own Cache-Control.
    expect(headers.CatalogHeadersPolicy).toEqual([ranges, { Header: "Cache-Control", Value: "max-age=3600", Override: false }]);
    const behaviors = (
      Object.values(json.Resources).find((r) => r.Type === "AWS::CloudFront::Distribution")!.Properties!.DistributionConfig as {
        CacheBehaviors: { PathPattern: string; ResponseHeadersPolicyId: { Ref: string } }[];
      }
    ).CacheBehaviors;
    const policyFor = Object.fromEntries(behaviors.map((b) => [b.PathPattern, b.ResponseHeadersPolicyId?.Ref ?? ""]));
    for (const path of ["/catalog/*catalog.json", "/catalog/*.json", "/catalog/*items.parquet", "/restricted/*.json", "/restricted/*items.parquet"]) {
      expect(policyFor[path]).toMatch(/^CatalogJsonHeadersPolicy/);
    }
    for (const path of ["/catalog/*", "/basemaps/*", "/restricted/*"]) expect(policyFor[path]).toMatch(/^CatalogHeadersPolicy/);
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
      "AddDataUrl",
      "CatalogBucketName",
      "CatalogUrl",
      "DistributionDomain",
      "DistributionId",
      "PortalUrl",
      "PublishCommand",
      "ReceiptUrl",
      "ViewerUrl",
      "WriterRoleArn",
    ]);
  });

  it("synthesizes a quick-create template for a release: no bootstrap, assets from the release bucket", () => {
    const release = synth("v9.9.9").toJSON() as { Parameters: Record<string, unknown>; Rules?: Record<string, unknown> };
    expect(Object.keys(release.Parameters).sort()).toEqual([
      "ActivityRetentionDays",
      "AdminEmail",
      "ApiRequestsPerSecond",
      "CatalogOnDelete",
      "CertificateArn",
      "DomainName",
      "MonthlyBudget",
      "OidcClientId",
      "OidcIssuer",
      "OidcScopes",
      "OwnCatalogBucket",
      "PriceClass",
      "SignIn",
      "SignInEmailFrom",
      "SignInEmailIdentity",
      "SignInMfa",
      "SiteTitle",
      "WebAclArn",
      "WriterPrincipal",
    ]);
    // Only the template's own parameter checks: no bootstrap version rule.
    expect(Object.keys(release.Rules ?? {}).sort()).toEqual(["CertificateNeedsDomain", "DomainNeedsCertificate"]);
    const text = JSON.stringify(release);
    expect(text).toContain("releases-${AWS::Region}");
    expect(text).toContain("v9.9.9/");
    expect(text).not.toContain("cdk-hnb659fds");
    // The ingest image comes from ECR Public, which Fargate pulls in any account and region.
    expect(text).toContain("ghcr.io/earthal-labs/regolith-ingest:v9.9.9");
  });

  describe("Add Data", () => {
    it("keeps members, groups and sharing in one on-demand table that the API alone reads and writes", () => {
      template.hasResourceProperties("AWS::DynamoDB::Table", {
        BillingMode: "PAY_PER_REQUEST",
        KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
      });
      const [api] = ofType("AWS::IAM::Policy").filter(([id]) => id.startsWith("AddDataApiServiceRoleDefaultPolicy"));
      const statements = (api![1].Properties!.PolicyDocument as { Statement: { Action: unknown; Resource: unknown }[] }).Statement;
      const dynamo = statements.filter((st) => JSON.stringify(st.Action).includes("dynamodb:"));
      expect(dynamo).toHaveLength(2);
      // Delete: revoking an access token (lambda/api/tokens.mjs).
      expect(dynamo[0]!.Action).toEqual(["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"]);
      expect(JSON.stringify(dynamo[0]!.Resource)).toMatch(/AddDataPortalTable/);
      // The activity archive: written in batches and read by month, nothing else.
      expect(dynamo[1]!.Action).toEqual(["dynamodb:BatchWriteItem", "dynamodb:Query"]);
      expect(JSON.stringify(dynamo[1]!.Resource)).toMatch(/AddDataAuditTable/);
      template.hasResourceProperties("AWS::DynamoDB::Table", {
        KeySchema: [
          { AttributeName: "month", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
        TimeToLiveSpecification: { AttributeName: "expires", Enabled: true },
      });
    });

    const resources = (type: string) => ofType(type).map(([, r]) => r);

    it("can require two-step sign-in with an authenticator app, off by default", () => {
      expect(json.Parameters.SignInMfa).toMatchObject({ Default: "Off", AllowedValues: ["Off", "Required"] });
      expect(json.Conditions.MfaRequired).toEqual({ "Fn::Equals": [{ Ref: "SignInMfa" }, "Required"] });
      const [pool] = resources("AWS::Cognito::UserPool") as { Properties: Record<string, unknown> }[];
      expect(pool!.Properties.MfaConfiguration).toEqual({ "Fn::If": ["MfaRequired", "ON", "OFF"] });
      // Authenticator apps only: text and email codes would need the stack to send messages of its own.
      expect(pool!.Properties.EnabledMfas).toEqual({ "Fn::If": ["MfaRequired", ["SOFTWARE_TOKEN_MFA"], { Ref: "AWS::NoValue" }] });
    });

    it("signs people in with Cognito by default, or any OIDC provider, or not at all", () => {
      expect(json.Parameters.SignIn).toMatchObject({ Default: "Cognito", AllowedValues: ["Cognito", "OIDC", "None"] });
      for (const type of ["AWS::Cognito::UserPool", "AWS::Cognito::UserPoolClient", "AWS::Cognito::UserPoolDomain", "AWS::Cognito::ManagedLoginBranding"]) {
        expect(
          resources(type).map((r) => r.Condition),
          type,
        ).toEqual(["UseCognito"]);
      }
      expect(resources("AWS::Cognito::UserPoolUser").map((r) => r.Condition)).toEqual(["UseCognito"]);
      // The sign-in page is the newer, branded one (it needs the Essentials plan), styled for the site client, with its mark.
      template.hasResourceProperties("AWS::Cognito::UserPool", { UserPoolTier: "ESSENTIALS" });
      template.hasResourceProperties("AWS::Cognito::UserPoolDomain", { ManagedLoginVersion: 2 });
      const [branding] = resources("AWS::Cognito::ManagedLoginBranding") as { Properties: Record<string, unknown>; DependsOn?: string[] }[];
      expect(branding!.Properties).toMatchObject({ UseCognitoProvidedValues: false, ClientId: { Ref: expect.stringMatching(/^AddDataUsersViewer/) } });
      expect(JSON.stringify(branding!.Properties.Settings)).toContain('"primaryButton"');
      expect(branding!.Properties.Assets).toEqual([expect.objectContaining({ Category: "FORM_LOGO", Extension: "SVG" })]);
      expect(branding!.DependsOn?.some((d) => d.startsWith("AddDataUsersDomain"))).toBe(true);
      // Nobody signs themselves up: admins are invited.
      template.hasResourceProperties("AWS::Cognito::UserPool", { AdminCreateUserConfig: { AllowAdminCreateUserOnly: true } });
      // A public client with the authorization code flow (PKCE in the browser). Every page with the site bar can sign
      // in and is sent back to itself, so Cognito must list each one (it showed a bare error page for the portal).
      const pages = ["/", "/index.html", "/portal.html", "/add.html", "/receipt.html"].map((page) => ({
        "Fn::Join": ["", ["https://", { "Fn::GetAtt": [Match.stringLikeRegexp("^Distribution"), "DomainName"] }, page]],
      }));
      template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
        GenerateSecret: false,
        AllowedOAuthFlows: ["code"],
        // With DomainName, the same pages on the site's own domain come first; without, the CloudFront address alone.
        CallbackURLs: { "Fn::If": ["HasDomain", Match.arrayWith(pages), pages] },
        LogoutURLs: { "Fn::If": ["HasDomain", Match.arrayWith(pages), pages] },
      });
    });

    it("gives the API the issuer and client of whichever provider is chosen", () => {
      const [api] = ofType("AWS::Lambda::Function").filter(([id]) => id.startsWith("AddDataApi"));
      const env = (api![1].Properties!.Environment as { Variables: Record<string, unknown> }).Variables;
      expect(JSON.stringify(env.OIDC_ISSUER)).toMatch(/"Fn::If":\["UseCognito".*"Fn::If":\["UseOidc",\{"Ref":"OidcIssuer"\},""\]/);
      expect(JSON.stringify(env.OIDC_CLIENT_ID)).toContain('{"Ref":"OidcClientId"}');
      // Roles live in the portal, not the token: the API only learns who the first administrator is.
      expect(env.ADMIN_EMAIL).toEqual({ Ref: "AdminEmail" });
      expect(env).not.toHaveProperty("ADMIN_CLAIM");
      expect(JSON.stringify(env.USER_POOL_ID)).toContain('"UseCognito"');
    });

    it("caps the API's request rate with the ApiRequestsPerSecond parameter", () => {
      template.hasResourceProperties("AWS::ApiGatewayV2::Stage", {
        DefaultRouteSettings: { ThrottlingRateLimit: { Ref: "ApiRequestsPerSecond" }, ThrottlingBurstLimit: { Ref: "ApiRequestsPerSecond" } },
      });
      expect(json.Parameters.ApiRequestsPerSecond).toMatchObject({ Default: 50 });
    });

    it("sends /api/* to the API, forwarding the Authorization header as part of the cache key", () => {
      const behaviors = (
        Object.values(json.Resources).find((r) => r.Type === "AWS::CloudFront::Distribution")!.Properties!.DistributionConfig as {
          CacheBehaviors: { PathPattern: string; AllowedMethods: string[]; CachePolicyId: { Ref: string } }[];
        }
      ).CacheBehaviors;
      const api = behaviors.find((b) => b.PathPattern === "/api/*")!;
      expect(api.AllowedMethods).toContain("POST");
      const policy = json.Resources[api.CachePolicyId.Ref]!.Properties!.CachePolicyConfig as {
        MaxTTL: number;
        ParametersInCacheKeyAndForwardedToOrigin: { HeadersConfig: { Headers: string[] } };
      };
      // Signed-out reads may be shared for a minute (the API says s-maxage=60 only for them).
      expect(policy.MaxTTL).toBe(60);
      expect(policy.ParametersInCacheKeyAndForwardedToOrigin.HeadersConfig.Headers).toEqual(["Authorization"]);
    });

    it("answers every catalog.json from the API, per visitor: Authorization in the cache key, signed-out copies a minute", () => {
      const dist = Object.values(json.Resources).find((r) => r.Type === "AWS::CloudFront::Distribution")!.Properties!.DistributionConfig as {
        CacheBehaviors: { PathPattern: string; TargetOriginId: string; CachePolicyId: { Ref: string } }[];
        Origins: { Id: string; DomainName: unknown }[];
      };
      const listing = dist.CacheBehaviors.find((b) => b.PathPattern === "/catalog/*catalog.json")!;
      const api = dist.CacheBehaviors.find((b) => b.PathPattern === "/api/*")!;
      const domainOf = (id: string) => JSON.stringify(dist.Origins.find((o) => o.Id === id)!.DomainName);
      expect(domainOf(listing.TargetOriginId)).toContain("AddDataHttpApi");
      expect(domainOf(listing.TargetOriginId)).toBe(domainOf(api.TargetOriginId));
      const policy = json.Resources[listing.CachePolicyId.Ref]!.Properties!.CachePolicyConfig as {
        MaxTTL: number;
        ParametersInCacheKeyAndForwardedToOrigin: { HeadersConfig: { Headers: string[] } };
      };
      expect(policy.MaxTTL).toBe(60);
      expect(policy.ParametersInCacheKeyAndForwardedToOrigin.HeadersConfig.Headers).toEqual(["Authorization"]);
      const routes = ofType("AWS::ApiGatewayV2::Route").map(([, r]) => r.Properties!.RouteKey);
      expect(routes).toEqual(expect.arrayContaining(["GET /catalog/{proxy+}", "HEAD /catalog/{proxy+}", "OPTIONS /catalog/{proxy+}"]));
    });

    it("lets the ingest task publish to catalog/ and move protected datasets to restricted/, nothing else in the catalog bucket", () => {
      const policies = ofType("AWS::IAM::Policy").filter(([id]) => id.startsWith("AddDataIngestTaskTaskRole"));
      expect(policies).toHaveLength(1);
      const text = JSON.stringify(policies[0]![1].Properties!.PolicyDocument);
      expect(text).toContain('"/catalog/*"');
      expect(text).toContain('"/restricted/*"');
      expect(text).toContain('"s3:prefix":["catalog","catalog/*","restricted/*"]');
      expect(text).not.toContain('"/basemaps/');
      expect(text).not.toMatch(/"s3:\*"|"cloudfront:\*"|"ecs:\*"/);
    });

    it("sends sign-in emails through the account's own SES only when SignInEmailFrom is set", () => {
      const pool = ofType("AWS::Cognito::UserPool")[0]![1];
      const config = JSON.stringify(pool.Properties!.EmailConfiguration);
      expect(config).toContain("OwnEmailSender");
      expect(config).toContain('"EmailSendingAccount":"DEVELOPER"');
      expect(config).toContain('"EmailSendingAccount":"COGNITO_DEFAULT"');
      expect(json.Parameters.SignInEmailFrom).toMatchObject({ Default: "" });
    });

    it("makes a cost alarm only when MonthlyBudget is above 0, emailing the first admin", () => {
      const [, budget] = ofType("AWS::Budgets::Budget")[0]!;
      expect(budget.Condition).toBe("HasBudget");
      expect(JSON.stringify(budget.Properties)).toContain('{"Ref":"AdminEmail"}');
      expect(json.Parameters.MonthlyBudget).toMatchObject({ Default: 0 });
    });

    it("lets the API read only the cookie signing key's parameter, for protected datasets", () => {
      const [, policy] = ofType("AWS::IAM::Policy").find(([id]) => id.startsWith("AddDataApiServiceRole"))!;
      const statements = (policy.Properties!.PolicyDocument as { Statement: { Action: string | string[]; Resource: unknown }[] }).Statement;
      const ssm = statements.filter((s) => JSON.stringify(s.Action).includes("ssm:"));
      expect(ssm.map((s) => s.Action)).toEqual(["ssm:GetParameter"]);
      expect(JSON.stringify(ssm[0]!.Resource)).toContain("cookie-signing-key");
    });

    it("lets the API start only the ingest task, in its own cluster", () => {
      const [, policy] = ofType("AWS::IAM::Policy").find(([id]) => id.startsWith("AddDataApiServiceRole"))!;
      const statements = (policy.Properties!.PolicyDocument as { Statement: { Action: string | string[]; Resource: unknown; Condition?: unknown }[] })
        .Statement;
      const run = statements.find((s) => s.Action === "ecs:RunTask")!;
      expect(JSON.stringify(run.Resource)).toContain("AddDataIngestTask");
      expect(JSON.stringify(run.Condition)).toContain("ecs:cluster");
      // The catalog: its JSON documents (item details edits), read and written, and new pictures put only into a
      // dataset's thumbnails/ folder. Never deleted, never data files.
      const catalog = statements.filter((s) => JSON.stringify(s.Resource).includes("/catalog/"));
      expect(catalog).toHaveLength(2);
      expect(catalog[0]!.Action).toEqual(["s3:GetObject", "s3:PutObject"]);
      expect(JSON.stringify(catalog[0]!.Resource)).toContain("/catalog/*.json");
      // Protected datasets' documents and pictures, edited the same way in restricted/.
      expect(JSON.stringify(catalog[0]!.Resource)).toContain("/restricted/*.json");
      expect(JSON.stringify(catalog[1]!.Resource)).toContain("/restricted/*/thumbnails/*");
      expect(catalog[1]!.Action).toBe("s3:PutObject");
      expect(JSON.stringify(catalog[1]!.Resource)).toContain("/catalog/*/thumbnails/*");
    });

    it("runs the task in public subnets with no NAT gateway, so idle costs nothing", () => {
      template.resourceCountIs("AWS::EC2::NatGateway", 0);
      template.resourceCountIs("AWS::EC2::Subnet", 2);
      template.hasResourceProperties("AWS::ECS::TaskDefinition", { RequiresCompatibilities: ["FARGATE"], EphemeralStorage: { SizeInGiB: 50 } });
    });

    it("tells the viewer how to sign in, with no secrets", () => {
      const [, deploy] = ofType("Custom::CDKBucketDeployment").find(([id]) => id.startsWith("ViewerCustomResource"))!;
      // config.json's values that come from the template are filled in at deploy time (SourceMarkers).
      const text = JSON.stringify(deploy.Properties!.SourceMarkers);
      expect(text).toContain('{"Ref":"SignIn"}');
      expect(text).toContain('"UseCognito"');
      expect(text).not.toMatch(/secret/i);
    });
  });
});

describe("catalog_emptier.py", () => {
  it("is the file the stack inlines", () => {
    const src = readFileSync(new URL("../lib/catalog_emptier.py", import.meta.url), "utf8");
    const fn = Object.values((synth().toJSON() as { Resources: Record<string, Resource> }).Resources).find(
      (r) => r.Type === "AWS::Lambda::Function" && JSON.stringify(r.Properties).includes("ZipFile") && String(r.Properties!.Runtime).startsWith("python"),
    )!;
    expect((fn.Properties!.Code as { ZipFile: string }).ZipFile).toBe(src);
  });
});
