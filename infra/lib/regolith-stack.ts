import { readFileSync } from "node:fs";
import {
  Aws,
  CfnCondition,
  CfnOutput,
  CfnParameter,
  CfnResource,
  CfnRule,
  CustomResource,
  Duration,
  Fn,
  Lazy,
  RemovalPolicy,
  Stack,
  Tags,
  TagManager,
  type StackProps,
} from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import { Construct, type IConstruct } from "constructs";
import { AddData, API_PREFIX } from "./add-data.ts";
import { logGroupName } from "./names.ts";
import { logsToOwnGroupOnly } from "./function-logs.ts";
import { describeResource } from "../lambda/api/inventory.mjs";

/** Where things live in the catalog bucket. Portolan CLI pushes to `s3://<bucket>/catalog`. */
export const CATALOG_PREFIX = "catalog";
export const VIEWER_PREFIX = "viewer";
// Restricted datasets, one Portolan catalog per dataset, served only with a signed cookie for it (docs/sharing.md).
export const RESTRICTED_PREFIX = "restricted";
/** The organization's own basemap files (Organization > Site > Basemaps), served to everyone at /basemaps/. */
export const BASEMAPS_PREFIX = "basemaps";

/** The viewer's Content-Security-Policy. Checked against the built viewer in a browser; see docs/deploy.md. */
export const VIEWER_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data: https:",
  "connect-src 'self' https: data: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join("; ");

/** Browser features the viewer's pages may use (Permissions-Policy): its own origin's location and full screen only. */
export const VIEWER_PERMISSIONS = "camera=(), microphone=(), payment=(), usb=(), geolocation=(self), fullscreen=(self)";

export interface RegolithStackProps extends StackProps {
  /** The built viewer (viewer/dist). */
  viewerDir: string;
  /** Release shown in the viewer and the template description, e.g. "v0.1.0" or "dev". */
  version: string;
  /**
   * What a build that isn't a release says it runs, on Organization > Deployment and in the viewer's config, e.g.
   * "main-5e66c21" for a deploy of main. Resource tags keep `version`, so a new commit doesn't retag every resource.
   */
  build?: string;
  /**
   * The ingest task's container image: "build" builds ingest/Dockerfile when deploying (needs Docker), anything
   * else is an image URI (releases use ECR Public). Default "build".
   */
  ingestImage?: string;
}

/**
 * The core of the stack: a private S3 bucket holding a Portolan catalog, CloudFront in front of it (Origin Access Control,
 * range requests, CORS), and the regolith-ui viewer as static files in the same bucket.
 *
 * Deleting the stack removes everything it made except the catalog bucket, which is kept unless the
 * CatalogOnDelete parameter says Delete.
 */
export class RegolithStack extends Stack {
  constructor(scope: Construct, id: string, props: RegolithStackProps) {
    // No AWS::CDK::Metadata resource: it reports the CDK version and construct names to AWS, and a customer's account
    // should hold only what Regolith needs (docs/resources.md).
    super(scope, id, { analyticsReporting: false, ...props });

    // DeletionPolicy taken from a parameter needs the language extensions transform.
    this.addTransform("AWS::LanguageExtensions");

    const siteTitle = new CfnParameter(this, "SiteTitle", {
      type: "String",
      default: "",
      maxLength: 80,
      description: "Title in the viewer's header. Leave blank to use the catalog's own title.",
    });
    const catalogOnDelete = new CfnParameter(this, "CatalogOnDelete", {
      type: "String",
      default: "Retain",
      allowedValues: ["Retain", "Delete"],
      description:
        "What happens to the catalog bucket and its data when this stack is deleted. Retain keeps it (you delete it by hand later). Delete empties and removes it.",
    });
    const ownBucketName = new CfnParameter(this, "OwnCatalogBucket", {
      type: "String",
      default: "",
      allowedPattern: "^$|^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$",
      constraintDescription: "an S3 bucket name, or blank",
      description:
        "Optional, at install only: an existing EMPTY S3 bucket in this region to hold the catalog, instead of one the stack makes. The stack sets it up (versioning, no public access, encryption, CORS) and replaces its bucket policy. It can't be changed later, and deleting the stack never deletes it. Blank: the stack makes the bucket.",
    });
    const priceClass = new CfnParameter(this, "PriceClass", {
      type: "String",
      default: "PriceClass_100",
      allowedValues: ["PriceClass_100", "PriceClass_200", "PriceClass_All"],
      description: "CloudFront edge locations. PriceClass_100 (North America and Europe) is the cheapest.",
    });

    const writerPrincipal = new CfnParameter(this, "WriterPrincipal", {
      type: "String",
      default: "",
      allowedPattern: "^(\\d{12}|arn:aws[a-z-]*:iam::\\d{12}:(root|role/.+|user/.+))?$",
      constraintDescription: "a 12-digit AWS account ID, an IAM role or user ARN, or blank",
      description:
        "Optional. An AWS account ID or IAM role ARN that may assume a writer role to publish to catalog/ and invalidate the cache, e.g. a scheduled pipeline. Leave blank for none.",
    });

    // ---- Your own domain (optional; docs/custom-domain.md) ---------------------------------------------------
    const domainName = new CfnParameter(this, "DomainName", {
      type: "String",
      default: "",
      allowedPattern: "^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+)?$",
      constraintDescription: "a lower-case domain name such as maps.example.org, or blank",
      description:
        "Optional. Your own address for the site, e.g. maps.example.org. Needs CertificateArn. After the deploy, point a CNAME (or alias) record at the DistributionDomain output. Leave blank to use the CloudFront address.",
    });
    const certificateArn = new CfnParameter(this, "CertificateArn", {
      type: "String",
      default: "",
      allowedPattern: "^(arn:aws[a-z-]*:acm:us-east-1:\\d{12}:certificate/[0-9a-f-]+)?$",
      constraintDescription: "an ACM certificate ARN in us-east-1 (CloudFront only uses certificates from there), or blank",
      description:
        "With DomainName: an issued ACM certificate in us-east-1 that covers it. CloudFront only uses certificates from us-east-1, wherever this stack is.",
    });
    const hasDomain = new CfnCondition(this, "HasDomain", { expression: Fn.conditionNot(Fn.conditionEquals(domainName.valueAsString, "")) });
    new CfnRule(this, "DomainNeedsCertificate", {
      ruleCondition: Fn.conditionNot(Fn.conditionEquals(domainName.valueAsString, "")),
      assertions: [
        {
          assert: Fn.conditionNot(Fn.conditionEquals(certificateArn.valueAsString, "")),
          assertDescription: "DomainName needs CertificateArn: an ACM certificate in us-east-1 that covers it.",
        },
      ],
    });
    new CfnRule(this, "CertificateNeedsDomain", {
      ruleCondition: Fn.conditionNot(Fn.conditionEquals(certificateArn.valueAsString, "")),
      assertions: [
        { assert: Fn.conditionNot(Fn.conditionEquals(domainName.valueAsString, "")), assertDescription: "CertificateArn is only used with DomainName." },
      ],
    });
    // A web ACL the owner attached outside the stack, usually by choosing a CloudFront flat-rate plan in the console
    // (docs/traffic.md). The template must name it, or a stack update would try to detach it.
    const webAclArn = new CfnParameter(this, "WebAclArn", {
      type: "String",
      default: "",
      allowedPattern: "^(arn:aws[a-z-]*:wafv2:us-east-1:\\d{12}:global/webacl/[^\\s]+)?$",
      constraintDescription: "a WAF web ACL ARN with CloudFront scope (arn:aws:wafv2:us-east-1:...:global/webacl/...), or blank",
      description:
        "Optional. The web ACL attached to this site's distribution, e.g. by a CloudFront pricing plan chosen in the console. Set it so stack updates keep it attached. Leave blank for none.",
    });
    const hasWebAcl = new CfnCondition(this, "HasWebAcl", { expression: Fn.conditionNot(Fn.conditionEquals(webAclArn.valueAsString, "")) });
    const apiRequestsPerSecond = new CfnParameter(this, "ApiRequestsPerSecond", {
      type: "Number",
      default: 50,
      minValue: 1,
      maxValue: 5000,
      description:
        "Most requests per second the portal API takes from everyone together before it answers 429 (busy). Caps what a flood of requests can cost. Signed-out page loads are mostly answered from CloudFront's cache and don't count.",
    });
    const monthlyBudget = new CfnParameter(this, "MonthlyBudget", {
      type: "Number",
      default: 0,
      minValue: 0,
      description:
        "Optional. US dollars a month. Above 0, AWS Budgets emails the first admin when this AWS account's costs reach 80% of it, and when they are forecast to pass it. 0: no alarm.",
    });
    const hasBudget = new CfnCondition(this, "HasBudget", { expression: Fn.conditionNot(Fn.conditionEquals(monthlyBudget.valueAsString, "0")) });
    this.templateOptions.metadata = {
      "AWS::CloudFormation::Interface": {
        ParameterGroups: [
          { Label: { default: "Your catalog" }, Parameters: [siteTitle.logicalId] },
          { Label: { default: "Your own domain (optional)" }, Parameters: [domainName.logicalId, certificateArn.logicalId] },
          { Label: { default: "Publishing" }, Parameters: [writerPrincipal.logicalId] },
          {
            Label: { default: "Sign-in" },
            Parameters: [
              "SignIn",
              "AdminEmail",
              "SignInMfa",
              "SignInEmailFrom",
              "SignInEmailIdentity",
              "ActivityRetentionDays",
              "OidcIssuer",
              "OidcClientId",
              "OidcScopes",
            ],
          },
          {
            Label: { default: "Advanced" },
            Parameters: [
              priceClass.logicalId,
              "ApiRequestsPerSecond",
              monthlyBudget.logicalId,
              webAclArn.logicalId,
              catalogOnDelete.logicalId,
              ownBucketName.logicalId,
            ],
          },
        ],
        ParameterLabels: {
          [siteTitle.logicalId]: { default: "Site title" },
          [catalogOnDelete.logicalId]: { default: "Catalog data when the stack is deleted" },
          [ownBucketName.logicalId]: { default: "Your own empty catalog bucket (install only)" },
          [priceClass.logicalId]: { default: "CloudFront price class" },
          [domainName.logicalId]: { default: "Domain name" },
          [certificateArn.logicalId]: { default: "Certificate ARN (us-east-1)" },
          ApiRequestsPerSecond: { default: "API requests per second (limit)" },
          SignInMfa: { default: "Two-step sign-in (Cognito)" },
          SignInEmailFrom: { default: "Send sign-in emails from (your SES)" },
          ActivityRetentionDays: { default: "Keep activity for (days, 0 = always)" },
          SignInEmailIdentity: { default: "SES identity, if a domain" },
          [monthlyBudget.logicalId]: { default: "Monthly cost alarm (USD)" },
          [webAclArn.logicalId]: { default: "Web ACL ARN (from a CloudFront pricing plan)" },
          [writerPrincipal.logicalId]: { default: "Who may publish (account ID or role ARN)" },
          SignIn: { default: "How people sign in" },
          AdminEmail: { default: "First administrator's email" },
          OidcIssuer: { default: "Issuer URL (OIDC)" },
          OidcClientId: { default: "Client id (OIDC)" },
          OidcScopes: { default: "Scopes (OIDC)" },
        },
      },
    };

    // ---- Catalog bucket -------------------------------------------------------------------------------------
    const bucket = new s3.Bucket(this, "CatalogBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // A mistaken push or delete can be undone for 30 days: S3 keeps replaced and deleted objects as old versions,
      // then expires them. Portolan rewrites catalog JSON on every push, so old versions are mostly small.
      versioned: true,
      lifecycleRules: [
        { id: "expire-old-versions", noncurrentVersionExpiration: Duration.days(30), expiredObjectDeleteMarker: true },
        { id: "abort-incomplete-uploads", abortIncompleteMultipartUploadAfter: Duration.days(7) },
      ],
      // Lets S3 answer CORS preflights that CloudFront forwards for /catalog/*.
      cors: [
        {
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedOrigins: ["*"],
          allowedHeaders: ["*"],
          exposedHeaders: ["Content-Range", "Content-Length", "Accept-Ranges", "ETag"],
          maxAge: 3600,
        },
        // An administrator's basemap file goes straight from the browser into basemaps/ with a presigned URL from the
        // API. The signature is the permission; this only lets the page read S3's answer.
        { allowedMethods: [s3.HttpMethods.PUT], allowedOrigins: ["*"], allowedHeaders: ["content-type"], exposedHeaders: ["ETag"], maxAge: 3600 },
      ],
      removalPolicy: RemovalPolicy.RETAIN, // replaced by the parameter below
    });
    const cfnBucket = bucket.node.defaultChild as s3.CfnBucket;
    cfnBucket.addOverride("DeletionPolicy", { Ref: catalogOnDelete.logicalId });
    // A replacement (never expected) must not throw the data away.
    cfnBucket.addOverride("UpdateReplacePolicy", "Retain");

    // With Delete, the bucket has to be empty before CloudFormation can remove it. With Retain the emptier keeps the
    // data, unless Delete site tagged the bucket, and then it removes the bucket too (lib/catalog_emptier.py).
    const emptier = bucketEmptier(this, "CatalogEmptier", bucket, "catalog-emptier", "Custom::CatalogEmptier", catalogOnDelete.valueAsString);

    // Your own bucket (OwnCatalogBucket): the stack's bucket, its policy and its emptier aren't made, and everything
    // else uses `catalog`, which names whichever bucket holds the catalog. ownBucket() checks and sets up the bucket.
    const useOwn = new CfnCondition(this, "UseOwnCatalogBucket", { expression: Fn.conditionNot(Fn.conditionEquals(ownBucketName.valueAsString, "")) });
    const makeBucket = new CfnCondition(this, "MakeCatalogBucket", { expression: Fn.conditionEquals(ownBucketName.valueAsString, "") });
    cfnBucket.cfnOptions.condition = makeBucket;
    applyCondition(emptier, makeBucket);
    const catalogName = Fn.conditionIf(useOwn.logicalId, ownBucketName.valueAsString, bucket.bucketName).toString();
    const catalog = s3.Bucket.fromBucketAttributes(this, "Catalog", {
      bucketName: catalogName,
      bucketArn: Fn.join("", ["arn:", Aws.PARTITION, ":s3:::", catalogName]),
    });
    const ownSetup = ownBucket(this, "OwnCatalogBucketSetup", ownBucketName.valueAsString);
    applyCondition(ownSetup, useOwn);

    // ---- CloudFront -----------------------------------------------------------------------------------------
    // CloudFront policy and OAC names are unique per account across all regions, and one account can hold many
    // Regolith stacks (hosted plans), so names come from the deployed stack's name and region.
    const cfName = (suffix: string) => Fn.join("-", [Aws.STACK_NAME, Aws.REGION, suffix]);
    const oac = new cloudfront.S3OriginAccessControl(this, "OriginAccessControl", {
      originAccessControlName: cfName("oac"),
      description: "Regolith: CloudFront reads the private catalog bucket",
    });
    const viewerOrigin = origins.S3BucketOrigin.withOriginAccessControl(bucket, {
      originAccessControl: oac,
      originPath: `/${VIEWER_PREFIX}`,
    });
    const catalogOrigin = origins.S3BucketOrigin.withOriginAccessControl(bucket, { originAccessControl: oac });

    // Two cache lifetimes for the catalog. The JSON (catalog, collections, items, styles) changes with every
    // `portolan push`, so it is kept for a minute; data files (PMTiles, COG, GeoParquet) for a day. Both honour a
    // Cache-Control header set on upload, within these bounds. A publisher that replaces a data file in place
    // invalidates it (the writer role may).
    const cachePolicy = (id: string, name: string, comment: string, defaultTtl: Duration, maxTtl: Duration) =>
      new cloudfront.CachePolicy(this, id, {
        cachePolicyName: cfName(name),
        comment,
        defaultTtl,
        minTtl: Duration.seconds(0),
        maxTtl,
        enableAcceptEncodingGzip: true,
        enableAcceptEncodingBrotli: true,
      });
    const catalogJsonCache = cachePolicy(
      "CatalogJsonCachePolicy",
      "catalog-json",
      "Regolith catalog JSON: 60 s by default",
      Duration.minutes(1),
      Duration.hours(1),
    );
    const catalogDataCache = cachePolicy(
      "CatalogCachePolicy",
      "catalog-cache",
      "Regolith catalog data: 1 day by default",
      Duration.days(1),
      Duration.days(365),
    );
    // Any site, QGIS, or a notebook can read the catalog, including range requests for PMTiles, COG and GeoParquet.
    // Protected datasets live under restricted/ and need a signed cookie instead (the /restricted/* behaviour).
    // The JSON gets its own copy with Cache-Control: no-cache. S3 objects carry no Cache-Control, so without it a
    // browser guesses a lifetime from Last-Modified (often hours) and a reload shows a catalog from before an edit
    // made on an item page or a push. no-cache makes the browser ask CloudFront each time (a 304 when unchanged);
    // CloudFront's own copy still follows catalogJsonCache and is invalidated by edits.
    const catalogHeadersPolicy = (id: string, name: string, comment: string, customHeaders?: cloudfront.ResponseCustomHeader[]) =>
      new cloudfront.ResponseHeadersPolicy(this, id, {
        responseHeadersPolicyName: cfName(name),
        comment,
        // CloudFront answers a ranged GET from its cache with 206 but without Accept-Ranges, so catalog checkers
        // (and some GIS clients) decide the host can't do range reads. Every catalog file can; say so when the
        // origin's own header didn't make it through.
        customHeadersBehavior: { customHeaders: [{ header: "Accept-Ranges", value: "bytes", override: false }, ...(customHeaders ?? [])] },
        corsBehavior: {
          accessControlAllowCredentials: false,
          accessControlAllowOrigins: ["*"],
          accessControlAllowHeaders: ["*"],
          accessControlAllowMethods: ["GET", "HEAD", "OPTIONS"],
          accessControlExposeHeaders: ["Content-Range", "Content-Length", "Accept-Ranges", "ETag"],
          accessControlMaxAge: Duration.hours(1),
          originOverride: true,
        },
        securityHeadersBehavior: {
          contentTypeOptions: { override: true },
          strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
          // Catalog files share the viewer's origin. If an HTML or SVG file is ever pushed to catalog/ and opened
          // directly, the sandbox keeps it from running script with the viewer's origin.
          contentSecurityPolicy: { contentSecurityPolicy: "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox", override: true },
        },
      });
    // Data files (PMTiles, COG, GeoParquet, thumbnails) carry no Cache-Control from S3, so browsers guessed a lifetime
    // from Last-Modified and revalidated thumbnails and tiles unpredictably. An hour, unless the file was uploaded with
    // its own Cache-Control (override false keeps that): a reload reuses them, and a file replaced in place reaches
    // browsers within the hour (CloudFront's copy is invalidated by the publisher).
    const catalogHeaders = catalogHeadersPolicy("CatalogHeadersPolicy", "catalog-headers", "Regolith catalog: CORS for range reads, browsers keep 1 h", [
      { header: "Cache-Control", value: "max-age=3600", override: false },
    ]);
    const catalogJsonHeaders = catalogHeadersPolicy("CatalogJsonHeadersPolicy", "catalog-json-headers", "Regolith catalog JSON: CORS, browsers revalidate", [
      { header: "Cache-Control", value: "no-cache", override: true },
    ]);

    // The viewer's own pages. Scripts only from the viewer itself; WebAssembly and blob: workers for COG decoding;
    // data and tiles over HTTPS from anywhere, because a catalog may link to data hosted elsewhere and the basemap
    // is a third-party tile service.
    const viewerHeaders = new cloudfront.ResponseHeadersPolicy(this, "ViewerHeadersPolicy", {
      responseHeadersPolicyName: cfName("viewer-headers"),
      comment: "Regolith viewer: security headers and Content-Security-Policy",
      // Browser features the viewer never uses stay off, so a script that slipped in couldn't ask for them either.
      // Location (the map's locate button) and full screen keep working.
      customHeadersBehavior: { customHeaders: [{ header: "Permissions-Policy", value: VIEWER_PERMISSIONS, override: true }] },
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: VIEWER_CSP, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.SAMEORIGIN, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
      },
    });

    const catalogBehavior = (cachePolicy: cloudfront.ICachePolicy, responseHeadersPolicy = catalogHeaders): cloudfront.BehaviorOptions => ({
      origin: catalogOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD_OPTIONS,
      cachePolicy,
      originRequestPolicy: cloudfront.OriginRequestPolicy.CORS_S3_ORIGIN,
      responseHeadersPolicy,
      compress: true,
    });

    // ---- Restricted datasets: only with a signed cookie for that dataset (docs/sharing.md) -----------------------
    const cookieKey = signingKey(this, "CookieSigningKey", Fn.join("/", ["", "regolith", Aws.STACK_NAME, "cookie-signing-key"]));
    const cookiePublicKey = new cloudfront.CfnPublicKey(this, "CookiePublicKey", {
      publicKeyConfig: {
        name: cfName("cookies"),
        callerReference: Fn.join("-", [Aws.STACK_NAME, "cookies", Fn.select(2, Fn.split("/", Aws.STACK_ID))]),
        encodedKey: cookieKey.publicKey,
        comment: "Regolith: verifies signed cookies for restricted datasets",
      },
    });
    const cookieKeyGroup = new cloudfront.CfnKeyGroup(this, "CookieKeyGroup", {
      keyGroupConfig: { name: cfName("cookies"), items: [cookiePublicKey.ref], comment: "Regolith: signed cookies for restricted datasets" },
    });
    const trustedKeyGroup = cloudfront.KeyGroup.fromKeyGroupId(this, "TrustedKeyGroup", cookieKeyGroup.ref);
    const restrictedBehavior = (cachePolicy: cloudfront.ICachePolicy, responseHeadersPolicy = catalogHeaders): cloudfront.BehaviorOptions => ({
      ...catalogBehavior(cachePolicy, responseHeadersPolicy),
      trustedKeyGroups: [trustedKeyGroup],
    });

    // Who finds a dataset (docs/sharing.md): every catalog.json is answered by the API, which leaves out the datasets
    // this visitor may not find. The API is made with Add Data below, so its address is filled in once it exists.
    // The cache key holds the Authorization header: signed out, everyone shares one copy for up to a minute.
    const apiAddress: { domain?: string } = {};
    const catalogListingCache = new cloudfront.CachePolicy(this, "CatalogListingCachePolicy", {
      cachePolicyName: cfName("catalog-listing"),
      comment: "Regolith catalog documents per visitor: Authorization in the key; signed-out reads kept 60 s",
      defaultTtl: Duration.seconds(0),
      minTtl: Duration.seconds(0),
      maxTtl: Duration.seconds(60),
      headerBehavior: cloudfront.CacheHeaderBehavior.allowList("Authorization"),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });
    const catalogListing: cloudfront.BehaviorOptions = {
      origin: new origins.HttpOrigin(Lazy.string({ produce: () => apiAddress.domain })),
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      cachePolicy: catalogListingCache,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: catalogJsonHeaders,
      compress: true,
    };

    const distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: Fn.join("", ["Regolith ", Aws.STACK_NAME]),
      defaultRootObject: "index.html",
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin: viewerOrigin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: viewerHeaders,
        compress: true,
      },
      // Order matters: CloudFront uses the first pattern that matches.
      additionalBehaviors: {
        [`/${CATALOG_PREFIX}/*catalog.json`]: catalogListing,
        [`/${CATALOG_PREFIX}/*.json`]: catalogBehavior(catalogJsonCache, catalogJsonHeaders),
        // Portolan's stac-geoparquet mirror of a collection's items: an index rewritten in place on every push,
        // which regolith-ui (0.4.2 and later) reads for time steps. Cache it like the JSON it mirrors.
        [`/${CATALOG_PREFIX}/*items.parquet`]: catalogBehavior(catalogJsonCache, catalogJsonHeaders),
        [`/${CATALOG_PREFIX}/*`]: catalogBehavior(catalogDataCache),
        [`/${BASEMAPS_PREFIX}/*`]: catalogBehavior(catalogDataCache),
        [`/${RESTRICTED_PREFIX}/*.json`]: restrictedBehavior(catalogJsonCache, catalogJsonHeaders),
        [`/${RESTRICTED_PREFIX}/*items.parquet`]: restrictedBehavior(catalogJsonCache, catalogJsonHeaders),
        [`/${RESTRICTED_PREFIX}/*`]: restrictedBehavior(catalogDataCache),
      },
    });
    const cfnDistribution = distribution.node.defaultChild as cloudfront.CfnDistribution;
    cfnDistribution.addPropertyOverride("DistributionConfig.PriceClass", priceClass.valueAsString);
    // Your own domain: CloudFront answers for it with your certificate (SNI, TLS 1.2 or later); the CloudFront address
    // keeps working too. Without one, the distribution keeps CloudFront's own certificate.
    cfnDistribution.addPropertyOverride("DistributionConfig.Aliases", Fn.conditionIf(hasDomain.logicalId, [domainName.valueAsString], Aws.NO_VALUE));
    cfnDistribution.addPropertyOverride(
      "DistributionConfig.ViewerCertificate",
      Fn.conditionIf(
        hasDomain.logicalId,
        { AcmCertificateArn: certificateArn.valueAsString, SslSupportMethod: "sni-only", MinimumProtocolVersion: "TLSv1.2_2021" },
        Aws.NO_VALUE,
      ),
    );
    cfnDistribution.addPropertyOverride("DistributionConfig.WebACLId", Fn.conditionIf(hasWebAcl.logicalId, webAclArn.valueAsString, Aws.NO_VALUE));
    // cfn-lint checks CertificateArn's blank default against the certificate ARN pattern, though the If above only uses
    // it with a domain (and the DomainNeedsCertificate rule makes sure there is one then).
    cfnDistribution.addMetadata("cfn-lint", { config: { ignore_checks: ["W1030"] } });
    // With your own bucket, CloudFront's bucket origins point at it (same Origin Access Control).
    const origins_ = (Stack.of(this).resolve(cfnDistribution.distributionConfig) as { origins?: { domainName?: unknown }[] }).origins ?? [];
    origins_.forEach((o, i) => {
      if (JSON.stringify(o.domainName ?? "").includes(this.getLogicalId(cfnBucket))) {
        cfnDistribution.addPropertyOverride(
          `DistributionConfig.Origins.${i}.DomainName`,
          Fn.conditionIf(useOwn.logicalId, Fn.join("", [ownBucketName.valueAsString, ".s3.", Aws.REGION, ".", Aws.URL_SUFFIX]), o.domainName),
        );
      }
    });
    const siteUrl = Fn.conditionIf(hasDomain.logicalId, `https://${domainName.valueAsString}`, `https://${distribution.distributionDomainName}`).toString();
    const distributionArn = Fn.join("", ["arn:", Aws.PARTITION, ":cloudfront::", Aws.ACCOUNT_ID, ":distribution/", distribution.distributionId]);

    // ---- Add Data: sign-in, API, ingest task ------------------------------------------------------------------
    const addData = new AddData(this, "AddData", {
      catalogBucket: catalog,
      catalogPrefix: CATALOG_PREFIX,
      basemapsPrefix: BASEMAPS_PREFIX,
      distribution,
      distributionArn,
      siteTitle: siteTitle.valueAsString,
      ingestImage: props.ingestImage ?? "build",
      emptyOnDelete: (scope, target) => void bucketEmptier(scope, "Emptier", target, "work-emptier"),
      customDomain: { condition: hasDomain, name: domainName.valueAsString },
      apiRequestsPerSecond: apiRequestsPerSecond.valueAsNumber,
      catalogOnDelete: catalogOnDelete.valueAsString,
      version: props.build ?? props.version,
      cookieKey: { parameterName: cookieKey.parameterName, parameterArn: cookieKey.parameterArn, keyPairId: cookiePublicKey.ref },
    });
    apiAddress.domain = addData.apiDomain;

    // ---- Cost alarm (MonthlyBudget) -----------------------------------------------------------------------------
    // The whole AWS account's monthly cost, since a stack's own costs only show in Budgets once its tags are turned on
    // as cost allocation tags. Emails the first admin at 80% of actual cost and at 100% of forecast.
    const notify = (threshold: number, notificationType: "ACTUAL" | "FORECASTED") => ({
      notification: { comparisonOperator: "GREATER_THAN", notificationType, threshold, thresholdType: "PERCENTAGE" },
      subscribers: [{ subscriptionType: "EMAIL", address: Fn.ref("AdminEmail") }],
    });
    const budget = new budgets.CfnBudget(this, "CostBudget", {
      budget: {
        budgetName: Fn.join("-", [Aws.STACK_NAME, "monthly"]),
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: monthlyBudget.valueAsNumber, unit: "USD" },
      },
      notificationsWithSubscribers: [notify(80, "ACTUAL"), notify(100, "FORECASTED")],
    });
    budget.cfnOptions.condition = hasBudget;

    // ---- Viewer ---------------------------------------------------------------------------------------------
    const viewerConfig = {
      title: siteTitle.valueAsString,
      catalogUrl: `${CATALOG_PREFIX}/catalog.json`,
      catalogBucket: catalog.bucketName,
      catalogPrefix: CATALOG_PREFIX,
      version: props.build ?? props.version,
      // Blank issuer = no web sign-in (SignIn=None): the viewer hides Add Data.
      auth: addData.viewerAuth,
      api: API_PREFIX,
    };
    // Two uploads with two cache lifetimes. Vite names every script and stylesheet in assets/ by a hash of its content,
    // so browsers keep those for a year without asking again. The pages and config.json name the current assets, so
    // browsers check them on every visit (a 304 from CloudFront when unchanged) and a deploy shows at once. The assets go up first, so
    // a page never names a file that isn't there yet.
    const uploadLogs = new logs.LogGroup(this, "ViewerDeploymentLogs", {
      logGroupName: logGroupName("website-upload"),
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const viewerAssets = new s3deploy.BucketDeployment(this, "ViewerAssets", {
      sources: [s3deploy.Source.asset(props.viewerDir)],
      destinationBucket: catalog,
      destinationKeyPrefix: `${VIEWER_PREFIX}/`,
      exclude: ["*"],
      include: ["assets/*"],
      prune: true,
      retainOnDelete: false,
      cacheControl: [s3deploy.CacheControl.fromString("public, max-age=31536000, immutable")],
      memoryLimit: 512,
      logGroup: uploadLogs,
    });
    const viewerDeployment = new s3deploy.BucketDeployment(this, "Viewer", {
      sources: [s3deploy.Source.asset(props.viewerDir), s3deploy.Source.jsonData("config.json", viewerConfig)],
      destinationBucket: catalog,
      destinationKeyPrefix: `${VIEWER_PREFIX}/`,
      exclude: ["assets/*"],
      prune: true,
      retainOnDelete: false,
      // max-age=0: browsers check each visit. s-maxage: CloudFront keeps its copy an hour (each deploy clears it), so
      // those checks don't reach S3.
      cacheControl: [s3deploy.CacheControl.fromString("public, max-age=0, s-maxage=3600")],
      distribution,
      distributionPaths: ["/*"],
      // Ask CloudFront to clear its copy, but don't hold the stack update on it: CloudFront sometimes can't confirm an
      // invalidation in time, which failed the update and then its rollback (UPDATE_ROLLBACK_FAILED) on 2026-12-18.
      waitForDistributionInvalidation: false,
      memoryLimit: 512,
      logGroup: uploadLogs,
    });
    viewerDeployment.node.addDependency(viewerAssets);
    // Both uploads run on one shared function and role.
    logsToOwnGroupOnly(viewerAssets.handlerRole, uploadLogs);
    // On stack delete, the website uploads clear viewer/ and the bucket policy goes before the catalog emptier runs:
    // when Delete site asked for the data to go too, the emptier then removes the bucket itself.
    // ...and on your own bucket, after it is set up. Each exists only with its condition, so the wait is a Ref inside an
    // If (a DependsOn on a resource that isn't made would fail the template).
    const emptierResource = emptier.node.findChild("Resource").node.defaultChild as CfnResource;
    const setupResource = ownSetup.node.findChild("Resource").node.defaultChild as CfnResource;
    (viewerAssets.node.children.find((c) => c instanceof CustomResource)!.node.defaultChild as CfnResource).addMetadata(
      "RegolithCatalogReady",
      Fn.conditionIf(makeBucket.logicalId, emptierResource.ref, setupResource.ref),
    );
    bucket.policy!.node.addDependency(emptier);
    (bucket.policy!.node.defaultChild as CfnResource).cfnOptions.condition = makeBucket;

    // Your own bucket's policy: what the stack's bucket policy says (HTTPS only; CloudFront reads it).
    const ownArn = Fn.join("", ["arn:", Aws.PARTITION, ":s3:::", ownBucketName.valueAsString]);
    const ownPolicy = new s3.CfnBucketPolicy(this, "OwnCatalogBucketPolicy", {
      bucket: ownBucketName.valueAsString,
      policyDocument: {
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: "s3:*",
            Resource: [ownArn, Fn.join("", [ownArn, "/*"])],
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          },
          {
            Effect: "Allow",
            Principal: { Service: "cloudfront.amazonaws.com" },
            Action: "s3:GetObject",
            Resource: Fn.join("", [ownArn, "/*"]),
            Condition: { StringEquals: { "AWS:SourceArn": distributionArn } },
          },
        ],
      },
    });
    ownPolicy.cfnOptions.condition = useOwn;
    ownPolicy.node.addDependency(ownSetup);

    // CDK gives its upload function write access to the whole bucket and invalidation rights on every
    // distribution in the account. It only needs viewer/ and this distribution, so deny the rest: the catalog is
    // the customer's data, and one account can hold many Regolith stacks.
    viewerDeployment.handlerRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        actions: ["s3:PutObject*", "s3:DeleteObject*", "s3:Abort*"],
        notResources: [catalog.arnForObjects(`${VIEWER_PREFIX}/*`)],
      }),
    );
    viewerDeployment.handlerRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        actions: ["cloudfront:CreateInvalidation"],
        notResources: [distributionArn],
      }),
    );

    // ---- Writer role (optional) -----------------------------------------------------------------------------
    // For a publisher outside the stack (a scheduled pipeline, CI, another account): publish to catalog/ with
    // Portolan CLI and invalidate the cache, nothing else.
    const hasWriter = new CfnCondition(this, "HasWriter", { expression: Fn.conditionNot(Fn.conditionEquals(writerPrincipal.valueAsString, "")) });
    const writer = new Construct(this, "Writer");
    const writerRole = new iam.Role(writer, "Role", {
      assumedBy: new iam.ArnPrincipal(writerPrincipal.valueAsString),
      description: "Regolith: publish to catalog/ and invalidate the CloudFront cache",
      maxSessionDuration: Duration.hours(1),
    });
    writerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: [catalog.bucketArn],
        conditions: { StringLike: { "s3:prefix": [CATALOG_PREFIX, `${CATALOG_PREFIX}/*`] } },
      }),
    );
    writerRole.addToPolicy(new iam.PolicyStatement({ actions: ["s3:GetBucketLocation"], resources: [catalog.bucketArn] }));
    writerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
        resources: [catalog.arnForObjects(`${CATALOG_PREFIX}/*`)],
      }),
    );
    writerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"],
        resources: [distributionArn],
      }),
    );
    applyCondition(writer, hasWriter);

    labelResources(this, props.version);

    // ---- Outputs --------------------------------------------------------------------------------------------
    const base = siteUrl;
    new CfnOutput(this, "ViewerUrl", { value: `${base}/`, description: "The map viewer" });
    new CfnOutput(this, "PortalUrl", { value: `${base}/portal.html`, description: "The dataset portal" });
    new CfnOutput(this, "AddDataUrl", { value: `${base}/add.html`, description: "Add data to the catalog (sign in as an admin)", condition: addData.signInOn });
    new CfnOutput(this, "ReceiptUrl", {
      value: `${base}/receipt.html`,
      description: "Everything this stack installed, with purpose and cost (sign in as an administrator)",
      condition: addData.signInOn,
    });
    new CfnOutput(this, "CatalogUrl", { value: `${base}/${CATALOG_PREFIX}/catalog.json`, description: "Root catalog.json, for QGIS, STAC tools or code" });
    new CfnOutput(this, "CatalogBucketName", { value: catalog.bucketName, description: "The private bucket holding the catalog" });
    new CfnOutput(this, "PublishCommand", {
      value: `portolan push s3://${catalog.bucketName}/${CATALOG_PREFIX}`,
      description: "Run in your local Portolan catalog to publish it here",
    });
    new CfnOutput(this, "DistributionId", { value: distribution.distributionId, description: "For cache invalidations" });
    new CfnOutput(this, "DistributionDomain", {
      value: distribution.distributionDomainName,
      description: "Point your domain's CNAME (or alias) record here when you use DomainName",
    });
    new CfnOutput(this, "WriterRoleArn", {
      value: writerRole.roleArn,
      description: "Role the WriterPrincipal assumes to publish the catalog",
      condition: hasWriter,
    });
  }
}

/**
 * A function and custom resource that empty `bucket` when the whole stack is deleted (never on an update).
 * Each bucket gets its own function, so a function never holds delete rights on a bucket it doesn't empty.
 */
function bucketEmptier(scope: Construct, id: string, bucket: s3.IBucket, logName: string, resourceType = "Custom::BucketEmptier", onDelete?: string) {
  const emptier = new Construct(scope, id);
  const emptierLogs = new logs.LogGroup(emptier, "Logs", {
    logGroupName: logGroupName(logName),
    retention: logs.RetentionDays.ONE_MONTH,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  const emptierFn = new lambda.Function(emptier, "Function", {
    runtime: lambda.Runtime.PYTHON_3_13,
    handler: "index.handler",
    code: lambda.Code.fromInline(readFileSync(new URL("./catalog_emptier.py", import.meta.url), "utf8")),
    timeout: Duration.minutes(15),
    memorySize: 256,
    logGroup: emptierLogs,
    description: "Empties a Regolith bucket when the stack is deleted.",
  });
  logsToOwnGroupOnly(emptierFn.role, emptierLogs);
  emptierFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["s3:ListBucket", "s3:ListBucketVersions"], resources: [bucket.bucketArn] }));
  emptierFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["s3:DeleteObject", "s3:DeleteObjectVersion"], resources: [bucket.arnForObjects("*")] }));
  emptierFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["cloudformation:DescribeStacks"], resources: [Aws.STACK_ID] }));
  if (onDelete !== undefined) {
    // The catalog: Delete site's tag says to remove a kept bucket as well.
    emptierFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["s3:GetBucketTagging", "s3:DeleteBucket"], resources: [bucket.bucketArn] }));
  }
  new CustomResource(emptier, "Resource", {
    serviceToken: emptierFn.functionArn,
    resourceType,
    properties: onDelete === undefined ? { BucketName: bucket.bucketName } : { BucketName: bucket.bucketName, OnDelete: onDelete },
  });
  return emptier;
}

/**
 * Checks and sets up your own catalog bucket (lib/own_bucket.py): at install only, empty, in this region. Never
 * touches the bucket on delete.
 */
function ownBucket(scope: Construct, id: string, bucketName: string) {
  const c = new Construct(scope, id);
  const fnLogs = new logs.LogGroup(c, "Logs", {
    logGroupName: logGroupName("own-bucket"),
    retention: logs.RetentionDays.ONE_MONTH,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  const fn = new lambda.Function(c, "Function", {
    runtime: lambda.Runtime.PYTHON_3_13,
    handler: "index.handler",
    code: lambda.Code.fromInline(readFileSync(new URL("./own_bucket.py", import.meta.url), "utf8")),
    timeout: Duration.minutes(2),
    memorySize: 256,
    logGroup: fnLogs,
    description: "Checks and sets up your own Regolith catalog bucket at install.",
  });
  logsToOwnGroupOnly(fn.role, fnLogs);
  const arn = Fn.join("", ["arn:", Aws.PARTITION, ":s3:::", bucketName]);
  fn.addToRolePolicy(
    new iam.PolicyStatement({
      actions: [
        "s3:GetBucketLocation",
        "s3:ListBucket",
        "s3:ListBucketVersions",
        "s3:PutBucketPublicAccessBlock",
        "s3:PutBucketOwnershipControls",
        "s3:PutEncryptionConfiguration",
        "s3:PutBucketVersioning",
        "s3:PutLifecycleConfiguration",
        "s3:PutBucketCORS",
      ],
      resources: [arn],
    }),
  );
  fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["cloudformation:DescribeStacks"], resources: [Aws.STACK_ID] }));
  new CustomResource(c, "Resource", {
    serviceToken: fn.functionArn,
    resourceType: "Custom::OwnCatalogBucket",
    properties: { BucketName: bucketName, Region: Aws.REGION },
  });
  return c;
}

/**
 * The key pair for CloudFront signed cookies: generated in the stack, private half in an SSM SecureString parameter
 * (read by the API to sign cookies), public half returned for the key group. See lib/signing_key.cjs.
 */
function signingKey(scope: Construct, id: string, parameterName: string) {
  const c = new Construct(scope, id);
  const keyLogs = new logs.LogGroup(c, "Logs", {
    logGroupName: logGroupName("key-maker"),
    retention: logs.RetentionDays.ONE_MONTH,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  const fn = new lambda.Function(c, "Function", {
    runtime: lambda.Runtime.NODEJS_22_X,
    handler: "index.handler",
    code: lambda.Code.fromInline(readFileSync(new URL("./signing_key.cjs", import.meta.url), "utf8")),
    timeout: Duration.minutes(1),
    memorySize: 256,
    logGroup: keyLogs,
    description: "Makes the key pair Regolith signs CloudFront cookies with.",
  });
  logsToOwnGroupOnly(fn.role, keyLogs);
  const parameterArn = Fn.join("", ["arn:", Aws.PARTITION, ":ssm:", Aws.REGION, ":", Aws.ACCOUNT_ID, ":parameter", parameterName]);
  fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["ssm:PutParameter", "ssm:GetParameter", "ssm:DeleteParameter"], resources: [parameterArn] }));
  const resource = new CustomResource(c, "Resource", {
    serviceToken: fn.functionArn,
    resourceType: "Custom::CookieSigningKey",
    properties: { ParameterName: parameterName },
  });
  return { publicKey: resource.getAttString("PublicKey"), parameterName, parameterArn };
}

/**
 * Tags every taggable resource with its stack, its part of the stack (docs/resources.md) and the Regolith version, and
 * fills in the IAM role and Lambda descriptions CDK leaves blank, from the inventory in lambda/api/inventory.mjs. The
 * tags work as cost allocation tags: activate `regolith:component` in Billing to see what each part costs.
 */
function labelResources(stack: Stack, version: string) {
  // On the resources only: CDK would also pass these as the stack's own tags, which can't hold a reference like the stack
  // name (CloudFormation refused the change set: "Tag [regolith:stack] contained invalid characters").
  const resourcesOnly = { excludeResourceTypes: ["aws:cdk:stack"] };
  Tags.of(stack).add("regolith:stack", Aws.STACK_NAME, resourcesOnly);
  Tags.of(stack).add("regolith:version", version, resourcesOnly);
  // One account can hold several Regolith sites: every resource of this one carries the same deployment id, the
  // stack's own unique id (the last part of its ARN), which stays the same through updates.
  Tags.of(stack).add("regolith:deployment", deploymentIdOf(), resourcesOnly);
  for (const c of stack.node.findAll()) {
    if (!(c instanceof CfnResource)) continue;
    const note = describeResource(stack.resolve(c.logicalId) as string, c.cfnResourceType);
    if (!note) continue; // the inventory test names it
    if (TagManager.isTaggable(c)) c.tags.setTag("regolith:component", note.component);
    // CDK writes the S3 gateway endpoint's Tags itself (just a Name), so it misses the tags above.
    else if (c instanceof ec2.CfnVPCEndpoint)
      c.addPropertyOverride("Tags", [
        { Key: "Name", Value: Fn.join(" ", [Aws.STACK_NAME, "S3 endpoint"]) },
        { Key: "regolith:component", Value: note.component },
        { Key: "regolith:stack", Value: Aws.STACK_NAME },
        { Key: "regolith:version", Value: version },
        { Key: "regolith:deployment", Value: deploymentIdOf() },
      ]);
    const description = note.purpose.slice(0, 250);
    if (c instanceof iam.CfnRole && !c.description) c.description = `Regolith: ${description}`.slice(0, 1000);
    if (c instanceof lambda.CfnFunction && !c.description) c.description = `Regolith: ${description}`.slice(0, 256);
  }
}

/** This deployment's id: the unique part of the stack's ARN (arn:...:stack/<name>/<id>), as the API reports it too. */
function deploymentIdOf(): string {
  return Fn.select(2, Fn.split("/", Aws.STACK_ID));
}

/** Puts every CloudFormation resource under `scope` behind `condition`. */
function applyCondition(scope: IConstruct, condition: CfnCondition) {
  for (const c of scope.node.findAll()) {
    if (c instanceof CfnResource) c.cfnOptions.condition = condition;
  }
}
