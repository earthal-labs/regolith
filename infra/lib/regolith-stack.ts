import { readFileSync } from "node:fs";
import {
  Aws,
  CfnCondition,
  CfnOutput,
  CfnParameter,
  CfnResource,
  CustomResource,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import { Construct, type IConstruct } from "constructs";

/** Where things live in the catalog bucket. Portolan CLI pushes to `s3://<bucket>/catalog`. */
export const CATALOG_PREFIX = "catalog";
export const VIEWER_PREFIX = "viewer";

export interface RegolithStackProps extends StackProps {
  /** The built viewer (viewer/dist). */
  viewerDir: string;
  /** Release shown in the viewer and the template description, e.g. "v0.1.0" or "dev". */
  version: string;
}

/**
 * Milestone 1: a private S3 bucket holding a Portolan catalog, CloudFront in front of it (Origin Access Control,
 * range requests, CORS), and the regolith-ui viewer as static files in the same bucket.
 *
 * Deleting the stack removes everything it made except the catalog bucket, which is kept unless the
 * CatalogOnDelete parameter says Delete.
 */
export class RegolithStack extends Stack {
  constructor(scope: Construct, id: string, props: RegolithStackProps) {
    super(scope, id, props);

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
    const priceClass = new CfnParameter(this, "PriceClass", {
      type: "String",
      default: "PriceClass_100",
      allowedValues: ["PriceClass_100", "PriceClass_200", "PriceClass_All"],
      description: "CloudFront edge locations. PriceClass_100 (North America and Europe) is the cheapest.",
    });

    this.templateOptions.metadata = {
      "AWS::CloudFormation::Interface": {
        ParameterGroups: [
          { Label: { default: "Your catalog" }, Parameters: [siteTitle.logicalId] },
          { Label: { default: "Advanced" }, Parameters: [priceClass.logicalId, catalogOnDelete.logicalId] },
        ],
        ParameterLabels: {
          [siteTitle.logicalId]: { default: "Site title" },
          [catalogOnDelete.logicalId]: { default: "Catalog data when the stack is deleted" },
          [priceClass.logicalId]: { default: "CloudFront price class" },
        },
      },
    };

    // ---- Catalog bucket -------------------------------------------------------------------------------------
    const bucket = new s3.Bucket(this, "CatalogBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // Lets S3 answer CORS preflights that CloudFront forwards for /catalog/*.
      cors: [
        {
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedOrigins: ["*"],
          allowedHeaders: ["*"],
          exposedHeaders: ["Content-Range", "Content-Length", "Accept-Ranges", "ETag"],
          maxAge: 3600,
        },
      ],
      removalPolicy: RemovalPolicy.RETAIN, // replaced by the parameter below
    });
    const cfnBucket = bucket.node.defaultChild as s3.CfnBucket;
    cfnBucket.addOverride("DeletionPolicy", { Ref: catalogOnDelete.logicalId });
    // A replacement (never expected) must not throw the data away.
    cfnBucket.addOverride("UpdateReplacePolicy", "Retain");

    // With Delete, the bucket has to be empty before CloudFormation can remove it.
    const deleteCatalog = new CfnCondition(this, "DeleteCatalogOnStackDelete", {
      expression: Fn.conditionEquals(catalogOnDelete.valueAsString, "Delete"),
    });
    const emptier = new Construct(this, "CatalogEmptier");
    const emptierLogs = new logs.LogGroup(emptier, "Logs", { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });
    const emptierFn = new lambda.Function(emptier, "Function", {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: "index.handler",
      code: lambda.Code.fromInline(readFileSync(new URL("./catalog_emptier.py", import.meta.url), "utf8")),
      timeout: Duration.minutes(15),
      memorySize: 256,
      logGroup: emptierLogs,
      description: "Empties the Regolith catalog bucket when the stack is deleted with CatalogOnDelete=Delete.",
    });
    emptierFn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["s3:ListBucket", "s3:ListBucketVersions"], resources: [bucket.bucketArn] }),
    );
    emptierFn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["s3:DeleteObject", "s3:DeleteObjectVersion"], resources: [bucket.arnForObjects("*")] }),
    );
    emptierFn.addToRolePolicy(new iam.PolicyStatement({ actions: ["cloudformation:DescribeStacks"], resources: [Aws.STACK_ID] }));
    new CustomResource(emptier, "Resource", {
      serviceToken: emptierFn.functionArn,
      resourceType: "Custom::CatalogEmptier",
      properties: { BucketName: bucket.bucketName },
    });
    applyCondition(emptier, deleteCatalog);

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

    // Catalog files change when someone runs `portolan push`, so cache briefly and revalidate. S3's own
    // Cache-Control headers win when Portolan sets them.
    const catalogCache = new cloudfront.CachePolicy(this, "CatalogCachePolicy", {
      cachePolicyName: cfName("catalog-cache"),
      comment: "Regolith catalog: short default TTL, honours origin Cache-Control",
      defaultTtl: Duration.minutes(5),
      minTtl: Duration.seconds(0),
      maxTtl: Duration.days(1),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });
    // Any site, QGIS, or a notebook can read the catalog, including range requests for PMTiles, COG and GeoParquet.
    // Milestone 3 (private catalogs) revisits this.
    const catalogHeaders = new cloudfront.ResponseHeadersPolicy(this, "CatalogHeadersPolicy", {
      responseHeadersPolicyName: cfName("catalog-headers"),
      comment: "Regolith catalog: CORS for range reads",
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
      },
    });

    const distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: Fn.join("", ["Regolith ", Aws.STACK_NAME]),
      defaultRootObject: "index.html",
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin: viewerOrigin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        compress: true,
      },
      additionalBehaviors: {
        [`/${CATALOG_PREFIX}/*`]: {
          origin: catalogOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
          cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD_OPTIONS,
          cachePolicy: catalogCache,
          originRequestPolicy: cloudfront.OriginRequestPolicy.CORS_S3_ORIGIN,
          responseHeadersPolicy: catalogHeaders,
          compress: true,
        },
      },
    });
    (distribution.node.defaultChild as cloudfront.CfnDistribution).addPropertyOverride(
      "DistributionConfig.PriceClass",
      priceClass.valueAsString,
    );

    // ---- Viewer ---------------------------------------------------------------------------------------------
    const viewerConfig = {
      title: siteTitle.valueAsString,
      catalogUrl: `${CATALOG_PREFIX}/catalog.json`,
      catalogBucket: bucket.bucketName,
      catalogPrefix: CATALOG_PREFIX,
      version: props.version,
    };
    new s3deploy.BucketDeployment(this, "Viewer", {
      sources: [s3deploy.Source.asset(props.viewerDir), s3deploy.Source.jsonData("config.json", viewerConfig)],
      destinationBucket: bucket,
      destinationKeyPrefix: `${VIEWER_PREFIX}/`,
      prune: true,
      retainOnDelete: false,
      cacheControl: [s3deploy.CacheControl.fromString("public, max-age=300")],
      distribution,
      distributionPaths: ["/*"],
      memoryLimit: 512,
      logGroup: new logs.LogGroup(this, "ViewerDeploymentLogs", {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });

    // ---- Outputs --------------------------------------------------------------------------------------------
    const base = `https://${distribution.distributionDomainName}`;
    new CfnOutput(this, "ViewerUrl", { value: `${base}/`, description: "The map viewer" });
    new CfnOutput(this, "PortalUrl", { value: `${base}/portal.html`, description: "The dataset portal" });
    new CfnOutput(this, "CatalogUrl", { value: `${base}/${CATALOG_PREFIX}/catalog.json`, description: "Root catalog.json, for QGIS, STAC tools or code" });
    new CfnOutput(this, "CatalogBucketName", { value: bucket.bucketName, description: "The private bucket holding the catalog" });
    new CfnOutput(this, "PublishCommand", {
      value: `portolan push s3://${bucket.bucketName}/${CATALOG_PREFIX}`,
      description: "Run in your local Portolan catalog to publish it here",
    });
    new CfnOutput(this, "DistributionId", { value: distribution.distributionId, description: "For cache invalidations" });
  }
}

/** Puts every CloudFormation resource under `scope` behind `condition`. */
function applyCondition(scope: IConstruct, condition: CfnCondition) {
  for (const c of scope.node.findAll()) {
    if (c instanceof CfnResource) c.cfnOptions.condition = condition;
  }
}
