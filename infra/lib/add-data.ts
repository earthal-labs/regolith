import { fileURLToPath } from "node:url";
import { Aws, CfnCondition, CfnParameter, Duration, Fn, RemovalPolicy, Stack, Tags } from "aws-cdk-lib";
import * as apigw from "aws-cdk-lib/aws-apigatewayv2";
import * as integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import { readFileSync } from "node:fs";
import { Construct } from "constructs";
import { logGroupName } from "./names.ts";
import { logsToOwnGroupOnly } from "./function-logs.ts";
import { signInBranding } from "./sign-in-branding.ts";

/** Where the API lives on the viewer's own origin. */
export const API_PREFIX = "api";
/** Sign-in choices. Any OpenID Connect provider fits "OIDC": Keycloak, Clerk, Auth0, Entra ID, Okta, your own. */
export const SIGN_IN = ["Cognito", "OIDC", "None"] as const;

export interface AddDataProps {
  catalogBucket: s3.IBucket;
  catalogPrefix: string;
  /** Where the organization's own basemap files go in the catalog bucket (served at /<prefix>/). */
  basemapsPrefix: string;
  distribution: cloudfront.Distribution;
  distributionArn: string;
  siteTitle: string;
  /** "build" builds ingest/Dockerfile on deploy (needs Docker); anything else is an image URI. */
  ingestImage: string;
  /** Makes a CloudFormation custom resource that empties a bucket when the stack is deleted. */
  emptyOnDelete: (scope: Construct, bucket: s3.IBucket) => void;
  /** The site's own domain (DomainName parameter), when it has one: sign-in returns there and uploads come from there. */
  customDomain: { condition: CfnCondition; name: string };
  /** Requests per second the API takes before answering 429 (ApiRequestsPerSecond parameter). */
  apiRequestsPerSecond: number;
  /** The CatalogOnDelete parameter ("Retain" or "Delete"): Delete site can't keep a catalog the stack was told to delete. */
  catalogOnDelete: string;
  /** The Regolith release this stack runs, shown on Organization > Deployment. */
  version: string;
  /** Protected datasets: the cookie signing key's SSM parameter and the CloudFront public key's id. */
  cookieKey?: { parameterName: string; parameterArn: string; keyPairId: string };
}

/**
 * Add Data: sign-in, an API at /api/*, a bucket for uploads and job records, and a Fargate task that runs
 * Portolan CLI on each job (see ingest/ and docs/add-data.md).
 *
 * Sign-in is OpenID Connect throughout. The stack makes a Cognito user pool by default; with SignIn=OIDC it uses
 * any other provider instead. With SignIn=None there is no sign-in and the API refuses every request.
 * Everything here costs nothing while idle except a few cents of S3 storage.
 */
export class AddData extends Construct {
  readonly viewerAuth: Record<string, string>;
  readonly signInOn: CfnCondition;
  /** The HTTP API's own host name, for CloudFront origins. */
  readonly apiDomain: string;

  constructor(scope: Construct, id: string, props: AddDataProps) {
    super(scope, id);
    const stack = Stack.of(this);
    const { catalogBucket, distribution } = props;
    const cloudfrontOrigin = `https://${distribution.distributionDomainName}`;
    const domainOrigin = `https://${props.customDomain.name}`;
    const hasDomain = props.customDomain.condition.logicalId;
    // The address people use: the site's own domain when it has one.
    const origin = Fn.conditionIf(hasDomain, domainOrigin, cloudfrontOrigin).toString();
    // Both addresses keep working with a custom domain, so both may sign in and upload.
    const eitherOrigin = (list: (o: string) => string[]) =>
      Fn.conditionIf(hasDomain, [...list(domainOrigin), ...list(cloudfrontOrigin)], list(cloudfrontOrigin));
    // Every page with the site bar can start a sign-in, and the provider sends people back to that page (without query
    // or hash). Cognito refuses a return address it doesn't list, with a bare error page.
    const pagesOf = (o: string) => ["/", "/index.html", "/portal.html", "/add.html", "/receipt.html"].map((page) => `${o}${page}`);
    const signInPages = pagesOf(cloudfrontOrigin);

    // ---- Parameters -------------------------------------------------------------------------------------------
    const signIn = new CfnParameter(stack, "SignIn", {
      type: "String",
      default: "Cognito",
      allowedValues: [...SIGN_IN],
      description:
        "How people sign in to the site. Cognito: the stack makes a user pool (set AdminEmail). OIDC: your own OpenID Connect provider (Keycloak, Clerk, Auth0, Entra ID...). None: no sign-in, so no members, sharing or Add Data; publish with Portolan CLI.",
    });
    const adminEmail = new CfnParameter(stack, "AdminEmail", {
      type: "String",
      allowedPattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$",
      constraintDescription: "an email address",
      description:
        "The first administrator. With Cognito, it emails them a temporary password. With your own provider, this verified email is an administrator.",
    });
    const oidcIssuer = new CfnParameter(stack, "OidcIssuer", {
      type: "String",
      default: "",
      allowedPattern: "^(https://[^\\s]+)?$",
      constraintDescription: "an https:// URL, or blank",
      description: "OIDC only. The provider's issuer URL (its /.well-known/openid-configuration must be public).",
    });
    const oidcClientId = new CfnParameter(stack, "OidcClientId", {
      type: "String",
      default: "",
      description:
        "OIDC only. The client id of a public client (authorization code with PKCE) whose redirect URLs are <viewer>/, /index.html, /portal.html, /add.html and /receipt.html (on your own domain too, if you set one).",
    });
    const oidcScopes = new CfnParameter(stack, "OidcScopes", {
      type: "String",
      default: "openid profile email",
      description: "OIDC only. Scopes to ask for, separated by spaces.",
    });
    const signInMfa = new CfnParameter(stack, "SignInMfa", {
      type: "String",
      default: "Off",
      allowedValues: ["Off", "Required"],
      description:
        "Cognito only. Required: everyone signs in with a code from an authenticator app as well as their password, and sets the app up at their next sign-in. With your own provider, set this in the provider.",
    });
    const emailFrom = new CfnParameter(stack, "SignInEmailFrom", {
      type: "String",
      default: "",
      allowedPattern: "^$|^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$",
      constraintDescription: "an email address, or blank",
      description:
        "Cognito only, optional. Send sign-in and invitation emails from this address through your own Amazon SES (in this region), instead of AWS's shared sender, which allows 50 a day. Verify the address or its domain in SES first, and move SES out of its sandbox to email anyone. Blank: the shared sender.",
    });
    const emailIdentity = new CfnParameter(stack, "SignInEmailIdentity", {
      type: "String",
      default: "",
      description:
        "Cognito only, optional. The SES identity that address belongs to, when you verified its domain (example.org) rather than the address itself. Blank: the address.",
    });
    const activityDays = new CfnParameter(stack, "ActivityRetentionDays", {
      type: "Number",
      default: 0,
      minValue: 0,
      description: "How many days the activity archive keeps each entry (who did what, with names as they were then). 0 keeps them until the stack is deleted.",
    });
    this.parameters = [signIn, adminEmail, signInMfa, emailFrom, emailIdentity, activityDays, oidcIssuer, oidcClientId, oidcScopes].map((p) => p.logicalId);

    const useCognito = new CfnCondition(stack, "UseCognito", { expression: Fn.conditionEquals(signIn.valueAsString, "Cognito") });
    const useOidc = new CfnCondition(stack, "UseOidc", { expression: Fn.conditionEquals(signIn.valueAsString, "OIDC") });
    this.signInOn = new CfnCondition(stack, "SignInOn", { expression: Fn.conditionOr(useCognito, useOidc) });

    // ---- Cognito (the default provider) -----------------------------------------------------------------------
    const pool = new cognito.UserPool(this, "Users", {
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      autoVerify: { email: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      passwordPolicy: { minLength: 12 },
      // Essentials is the plan that includes the branded sign-in page (managed login). It is free up to AWS's monthly
      // active user allowance, like the lighter plan.
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      // People sign in here to change the catalog. Deleting the stack deletes them too: nothing but the catalog
      // bucket outlives the stack.
      removalPolicy: RemovalPolicy.DESTROY,
      deletionProtection: false,
    });
    // Two-step sign-in, when the SignInMfa setting asks for it: one-time codes from an authenticator app (TOTP). The
    // hosted sign-in page walks each person through adding the app at their next sign-in. Text and email codes would
    // need the stack to send messages of its own, so they stay off. Changing the setting is an in-place update.
    const mfaOn = new CfnCondition(stack, "MfaRequired", { expression: Fn.conditionEquals(signInMfa.valueAsString, "Required") });
    const cfnPool = pool.node.defaultChild as cognito.CfnUserPool;
    cfnPool.mfaConfiguration = Fn.conditionIf(mfaOn.logicalId, "ON", "OFF").toString();
    cfnPool.enabledMfas = Fn.conditionIf(mfaOn.logicalId, ["SOFTWARE_TOKEN_MFA"], Aws.NO_VALUE) as unknown as string[];
    // Your own sender (SignInEmailFrom): Cognito sends through the account's SES identity. Switching back and forth is an
    // in-place update of the pool.
    const ownSender = new CfnCondition(stack, "OwnEmailSender", { expression: Fn.conditionNot(Fn.conditionEquals(emailFrom.valueAsString, "")) });
    const identity = Fn.conditionIf(
      new CfnCondition(stack, "EmailIdentityGiven", { expression: Fn.conditionNot(Fn.conditionEquals(emailIdentity.valueAsString, "")) }).logicalId,
      emailIdentity.valueAsString,
      emailFrom.valueAsString,
    ).toString();
    cfnPool.emailConfiguration = Fn.conditionIf(
      ownSender.logicalId,
      {
        EmailSendingAccount: "DEVELOPER",
        From: emailFrom.valueAsString,
        SourceArn: Fn.join("", ["arn:", Aws.PARTITION, ":ses:", Aws.REGION, ":", Aws.ACCOUNT_ID, ":identity/", identity]),
      },
      { EmailSendingAccount: "COGNITO_DEFAULT" },
    ) as unknown as cognito.CfnUserPool.EmailConfigurationProperty;
    // The hosted sign-in page's address must be unique in the region; the stack's id makes it so.
    const domain = pool.addDomain("Domain", {
      cognitoDomain: { domainPrefix: Fn.join("-", ["regolith", Fn.select(2, Fn.split("/", Aws.STACK_ID))]) },
      // The newer sign-in page, which takes the branding below. The classic one can't be styled to match the site.
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });
    const client = pool.addClient("Viewer", {
      generateSecret: false,
      authFlows: { userSrp: false },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: signInPages,
        logoutUrls: signInPages,
      },
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(1),
    });
    const cfnClient = client.node.defaultChild as cognito.CfnUserPoolClient;
    cfnClient.addPropertyOverride("CallbackURLs", eitherOrigin(pagesOf));
    cfnClient.addPropertyOverride("LogoutURLs", eitherOrigin(pagesOf));
    // The sign-in page in Regolith's colours with its mark above the form (signInBranding in sign-in-branding.ts).
    const branding = new cognito.CfnManagedLoginBranding(this, "SignInBranding", {
      userPoolId: pool.userPoolId,
      clientId: client.userPoolClientId,
      useCognitoProvidedValues: false,
      ...signInBranding(),
    });
    branding.cfnOptions.condition = useCognito;
    branding.node.addDependency(domain);
    const admin = new cognito.CfnUserPoolUser(this, "FirstAdmin", {
      userPoolId: pool.userPoolId,
      username: adminEmail.valueAsString,
      userAttributes: [
        { name: "email", value: adminEmail.valueAsString },
        { name: "email_verified", value: "true" },
      ],
      desiredDeliveryMediums: ["EMAIL"],
    });
    // The first sign-in with this verified email becomes the portal's first administrator (claimMembership).
    admin.cfnOptions.condition = useCognito;
    for (const c of pool.node.findAll()) {
      if (c instanceof cognito.CfnUserPool || c instanceof cognito.CfnUserPoolDomain || c instanceof cognito.CfnUserPoolClient)
        c.cfnOptions.condition = useCognito;
    }

    const pick = (cognitoValue: string, oidcValue: string) =>
      Fn.conditionIf(useCognito.logicalId, cognitoValue, Fn.conditionIf(useOidc.logicalId, oidcValue, "")).toString();
    const issuer = pick(pool.userPoolProviderUrl, oidcIssuer.valueAsString);
    const clientId = pick(client.userPoolClientId, oidcClientId.valueAsString);
    const scopes = Fn.conditionIf(useCognito.logicalId, "openid email profile", oidcScopes.valueAsString).toString();

    // What the viewer needs to sign people in (config.json). No secrets: the client is public and uses PKCE.
    this.viewerAuth = {
      issuer,
      clientId,
      scopes,
      provider: signIn.valueAsString,
    };

    // ---- Work bucket: uploads and job records -----------------------------------------------------------------
    const work = new s3.Bucket(this, "WorkBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      lifecycleRules: [
        { id: "expire-uploads", prefix: "uploads/", expiration: Duration.days(3), abortIncompleteMultipartUploadAfter: Duration.days(1) },
        { id: "expire-jobs", prefix: "jobs/", expiration: Duration.days(30) },
      ],
      // The browser uploads straight to S3 with a presigned URL from the API.
      cors: [
        { allowedMethods: [s3.HttpMethods.PUT], allowedOrigins: [cloudfrontOrigin], allowedHeaders: ["content-type"], exposedHeaders: ["ETag"], maxAge: 3600 },
      ],
    });
    (work.node.defaultChild as s3.CfnBucket).addPropertyOverride(
      "CorsConfiguration.CorsRules.0.AllowedOrigins",
      eitherOrigin((o) => [o]),
    );
    props.emptyOnDelete(this, work);

    // ---- Network for the task: public subnets only (no NAT gateway, so no hourly cost) ---------------------------
    const vpc = new ec2.Vpc(this, "Network", {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
      // CDK would add a Lambda for this, with a log group that outlives the stack. The task uses its own group.
      restrictDefaultSecurityGroup: false,
    });
    vpc.addGatewayEndpoint("S3", { service: ec2.GatewayVpcEndpointAwsService.S3 });
    // The EC2 console lists networks by their Name tag; CDK's default is the construct path, the same for every stack.
    Tags.of(vpc).add("Name", Fn.join(" ", [Aws.STACK_NAME, "Add Data jobs"]));
    const taskSecurityGroup = new ec2.SecurityGroup(this, "TaskSecurityGroup", {
      vpc,
      description: "Regolith ingest task: outbound only",
      allowAllOutbound: true,
    });

    // ---- The ingest task --------------------------------------------------------------------------------------
    const cluster = new ecs.Cluster(this, "Cluster", { vpc, containerInsightsV2: ecs.ContainerInsights.DISABLED });
    const task = new ecs.FargateTaskDefinition(this, "IngestTask", {
      family: Fn.join("-", [Aws.STACK_NAME, "ingest"]),
      cpu: 2048,
      memoryLimitMiB: 8192,
      ephemeralStorageGiB: 50,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
    });
    const taskLogs = new logs.LogGroup(this, "IngestLogs", {
      logGroupName: logGroupName("ingest"),
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const image =
      props.ingestImage === "build"
        ? ecs.ContainerImage.fromAsset(fileURLToPath(new URL("../../ingest", import.meta.url)))
        : ecs.ContainerImage.fromRegistry(props.ingestImage);
    const container = task.addContainer("ingest", {
      image,
      logging: ecs.LogDrivers.awsLogs({ logGroup: taskLogs, streamPrefix: "ingest" }),
      environment: {
        WORK_BUCKET: work.bucketName,
        CATALOG_BUCKET: catalogBucket.bucketName,
        CATALOG_PREFIX: props.catalogPrefix,
        DISTRIBUTION_ID: distribution.distributionId,
        CATALOG_TITLE: props.siteTitle,
        PUBLIC_URL: `${origin}/`,
      },
    });
    work.grantRead(task.taskRole, "uploads/*");
    work.grantRead(task.taskRole, "jobs/*");
    work.grantPut(task.taskRole, "jobs/*");
    // Catalog check results, shown on Organization > Status.
    work.grantReadWrite(task.taskRole, "health/*");
    task.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        // ListBucketVersions: restoring a dataset's earlier version reads the bucket's object versions.
        actions: ["s3:ListBucket", "s3:ListBucketVersions"],
        resources: [catalogBucket.bucketArn],
        conditions: { StringLike: { "s3:prefix": [props.catalogPrefix, `${props.catalogPrefix}/*`, "restricted/*"] } },
      }),
    );
    task.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        // GetObjectVersion: copying an earlier version back (Restore). DeleteObject only adds delete markers in the
        // versioned bucket; nothing here may delete an object version.
        actions: ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
        resources: [catalogBucket.arnForObjects(`${props.catalogPrefix}/*`), catalogBucket.arnForObjects("restricted/*")],
      }),
    );
    // Protecting a dataset's files moves it between catalog/ and restricted/, recorded in protected/<id>.json.
    work.grantReadWrite(task.taskRole, "protected/*");
    work.grantDelete(task.taskRole, "protected/*");
    task.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"], resources: [props.distributionArn] }),
    );

    // ---- API --------------------------------------------------------------------------------------------------
    // Members, roles, groups and sharing (docs/sharing.md): one item, on demand, so an idle portal costs nothing.
    const portalTable = new dynamodb.Table(this, "PortalTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      // Membership belongs to this stack: deleting the stack deletes it, like the sign-in pool.
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // The activity archive (lambda/api/audit.mjs): every activity entry, one item each by month, kept for good so the
    // Activity page and its export reach back further than the portal's latest 300. On demand: a few cents a year.
    const auditTable = new dynamodb.Table(this, "AuditTable", {
      partitionKey: { name: "month", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      // With ActivityRetentionDays, each entry carries the time DynamoDB removes it (free).
      timeToLiveAttribute: "expires",
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      // Part of the organization, like the portal table: deleting the stack deletes it. Export it first.
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const apiLogs = new logs.LogGroup(this, "ApiLogs", {
      logGroupName: logGroupName("api"),
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // Bundled with esbuild at synth: the API imports the portal rules from regolith-ui/core (about 12 kB).
    const fn = new nodejs.NodejsFunction(this, "Api", {
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: fileURLToPath(new URL("../lambda/api/index.mjs", import.meta.url)),
      handler: "handler",
      bundling: { format: nodejs.OutputFormat.ESM, target: "node22", minify: true, sourceMap: false, mainFields: ["module", "main"] },
      timeout: Duration.seconds(15),
      memorySize: 256,
      logGroup: apiLogs,
      description: "Regolith Add Data API: sign-in check, upload URLs, ingest jobs",
      environment: {
        OIDC_ISSUER: issuer,
        OIDC_CLIENT_ID: clientId,
        ADMIN_EMAIL: adminEmail.valueAsString,
        PORTAL_TABLE: portalTable.tableName,
        AUDIT_TABLE: auditTable.tableName,
        ACTIVITY_RETENTION_DAYS: activityDays.valueAsString,
        // Cognito only: invitations create the person's sign-in, and Cognito emails them a temporary password.
        USER_POOL_ID: pick(pool.userPoolId, ""),
        WORK_BUCKET: work.bucketName,
        CLUSTER_ARN: cluster.clusterArn,
        TASK_DEFINITION_ARN: task.taskDefinitionArn,
        CONTAINER_NAME: container.containerName,
        SUBNETS: Fn.join(
          ",",
          vpc.publicSubnets.map((s) => s.subnetId),
        ),
        SECURITY_GROUP: taskSecurityGroup.securityGroupId,
        // The install receipt (GET /api/receipt) reads this stack's resource list.
        STACK_ID: Aws.STACK_ID,
        REGOLITH_VERSION: props.version,
        // Item details edits (PATCH /api/portal/items/:id/details) rewrite a dataset's collection.json.
        CATALOG_BUCKET: catalogBucket.bucketName,
        CATALOG_PREFIX: props.catalogPrefix,
        BASEMAPS_PREFIX: props.basemapsPrefix,
        DISTRIBUTION_ID: distribution.distributionId,
        ...(props.cookieKey ? { COOKIE_KEY_PARAMETER: props.cookieKey.parameterName, COOKIE_KEY_PAIR_ID: props.cookieKey.keyPairId } : {}),
      },
    });
    // Protected datasets: the API signs each person's cookies with the private key, and reads where each protected
    // dataset went (protected/<id>.json, written by the worker).
    if (props.cookieKey) fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["ssm:GetParameter"], resources: [props.cookieKey.parameterArn] }));
    work.grantReadWrite(fn, "protected/*");
    fn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["s3:ListBucket"], resources: [work.bucketArn], conditions: { StringLike: { "s3:prefix": ["protected/*"] } } }),
    );
    // The install receipt: read-only, and only this stack.
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["cloudformation:DescribeStacks", "cloudformation:ListStackResources"], resources: [Aws.STACK_ID] }));
    work.grantReadWrite(fn, "jobs/*");
    work.grantReadWrite(fn, "health/*");
    // Saved web maps (maps/<id>.json): read, written and deleted only through the API, which checks sharing.
    work.grantReadWrite(fn, "maps/*");
    work.grantDelete(fn, "maps/*");
    fn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"], resources: [portalTable.tableArn] }),
    );
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["dynamodb:BatchWriteItem", "dynamodb:Query"], resources: [auditTable.tableArn] }));
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        // Invitations make a sign-in; Delete account (DELETE /api/portal/me) removes the caller's own.
        actions: ["cognito-idp:AdminCreateUser", "cognito-idp:AdminDeleteUser"],
        // Only Cognito stacks have a pool; the others get an ARN that matches nothing.
        resources: [
          Fn.conditionIf(
            useCognito.logicalId,
            pool.userPoolArn,
            Fn.join("", ["arn:", Aws.PARTITION, ":cognito-idp:", Aws.REGION, ":", Aws.ACCOUNT_ID, ":userpool/none"]),
          ).toString(),
        ],
      }),
    );
    work.grantPut(fn, "uploads/*"); // presigned upload URLs carry the function's own permission
    // Item details edits: read and write the catalog's JSON documents only (never its data files), then clear the cache.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject", "s3:PutObject"],
        resources: [catalogBucket.arnForObjects(`${props.catalogPrefix}/*.json`), catalogBucket.arnForObjects("restricted/*.json")],
      }),
    );
    // A dataset's new picture from its item page: written only into a thumbnails/ folder inside the catalog.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:PutObject"],
        resources: [catalogBucket.arnForObjects(`${props.catalogPrefix}/*/thumbnails/*`), catalogBucket.arnForObjects("restricted/*/thumbnails/*")],
      }),
    );
    // Organization > Site > Basemaps: administrators' .pmtiles files go into basemaps/ through presigned URLs (which
    // carry this permission), and files no saved basemap names any more are removed after a day.
    fn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["s3:PutObject", "s3:DeleteObject"], resources: [catalogBucket.arnForObjects(`${props.basemapsPrefix}/*`)] }),
    );
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: [catalogBucket.bucketArn],
        conditions: { StringLike: { "s3:prefix": [`${props.basemapsPrefix}/*`] } },
      }),
    );
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["cloudfront:CreateInvalidation"], resources: [props.distributionArn] }));
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ecs:RunTask"],
        resources: [task.taskDefinitionArn],
        conditions: { ArnEquals: { "ecs:cluster": cluster.clusterArn } },
      }),
    );
    logsToOwnGroupOnly(fn.role, apiLogs);
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ["iam:PassRole"], resources: [task.taskRole.roleArn, task.obtainExecutionRole().roleArn] }));

    const api = new apigw.HttpApi(this, "HttpApi", {
      apiName: Fn.join("-", [Aws.STACK_NAME, "api"]),
      description: "Regolith Add Data API (reached through CloudFront at /api/*)",
      createDefaultStage: true,
    });
    const apiIntegration = new integrations.HttpLambdaIntegration("Lambda", fn);
    api.addRoutes({ path: `/${API_PREFIX}/{proxy+}`, methods: [apigw.HttpMethod.ANY], integration: apiIntegration });
    // Every catalog.json, filtered for the visitor (lambda/api/listing.mjs); the stack routes /catalog/*catalog.json here.
    api.addRoutes({
      path: `/${props.catalogPrefix}/{proxy+}`,
      methods: [apigw.HttpMethod.GET, apigw.HttpMethod.HEAD, apigw.HttpMethod.OPTIONS],
      integration: apiIntegration,
    });
    this.apiDomain = Fn.select(2, Fn.split("/", api.apiEndpoint));
    // A ceiling on what the API (and so the function, the table and the bill) takes, whoever is asking: past it, API
    // Gateway answers 429 itself at no charge. Steady requests per second, with the same number as the burst allowance.
    // Signed-out reads are mostly answered by CloudFront (sharedForVisitors in lambda/api/index.mjs), so this is
    // for traffic that gets past the cache: tokens, POSTs, cache-busting query strings.
    (api.defaultStage!.node.defaultChild as apigw.CfnStage).addPropertyOverride("DefaultRouteSettings", {
      ThrottlingRateLimit: props.apiRequestsPerSecond,
      ThrottlingBurstLimit: props.apiRequestsPerSecond,
    });

    // ---- Delete site (Organization > Deployment) -------------------------------------------------------------
    // The API checks the administrator and the typed stack name, then starts the remover, which (optionally) tags
    // the catalog bucket for deletion and asks CloudFormation to delete the stack as SiteRemoverRole. That role can't delete itself,
    // so the stack keeps it (DeletionPolicy Retain): the one thing Delete site leaves, named in the receipt and docs.
    const arn = (service: string, resource: string, region: string = Aws.REGION) =>
      Fn.join("", ["arn:", Aws.PARTITION, ":", service, ":", region, ":", Aws.ACCOUNT_ID, ":", resource]);
    const stackPrefix = (service: string, resource: string) =>
      Fn.join("", ["arn:", Aws.PARTITION, ":", service, ":", Aws.REGION, ":", Aws.ACCOUNT_ID, ":", resource, Aws.STACK_NAME, "-*"]);
    const ownedByStack = { StringEquals: { "aws:ResourceTag/aws:cloudformation:stack-id": Aws.STACK_ID } };
    const removerRole = new iam.Role(this, "SiteRemoverRole", {
      assumedBy: new iam.ServicePrincipal("cloudformation.amazonaws.com"),
      description: "Regolith Delete site: CloudFormation deletes this stack as this role. Kept after the delete; remove it by hand.",
      // Inline, so the permissions live on the role itself and stay while CloudFormation deletes everything else.
      inlinePolicies: {
        DeleteThisStack: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({ actions: ["cloudformation:DescribeStacks", "cloudformation:DescribeStackResources"], resources: [Aws.STACK_ID] }),
            // Functions (custom resources run on delete), their roles and log groups: all named after the stack.
            new iam.PolicyStatement({
              actions: [
                "lambda:DeleteFunction",
                "lambda:GetFunction",
                "lambda:InvokeFunction",
                "lambda:RemovePermission",
                "lambda:GetPolicy",
                "lambda:ListTags",
              ],
              resources: [stackPrefix("lambda", "function:")],
            }),
            new iam.PolicyStatement({ actions: ["lambda:DeleteLayerVersion", "lambda:GetLayerVersion"], resources: [arn("lambda", "layer:*")] }),
            new iam.PolicyStatement({
              actions: [
                "iam:DeleteRole",
                "iam:DeleteRolePolicy",
                "iam:DetachRolePolicy",
                "iam:GetRole",
                "iam:GetRolePolicy",
                "iam:ListRolePolicies",
                "iam:ListAttachedRolePolicies",
                "iam:ListInstanceProfilesForRole",
              ],
              resources: [Fn.join("", ["arn:", Aws.PARTITION, ":iam::", Aws.ACCOUNT_ID, ":role/", Aws.STACK_NAME, "-*"])],
            }),
            new iam.PolicyStatement({
              actions: ["logs:DeleteLogGroup", "logs:ListTagsForResource"],
              resources: [arn("logs", Fn.join("", ["log-group:/regolith/", Aws.STACK_NAME, "/*"]))],
            }),
            new iam.PolicyStatement({ actions: ["logs:DescribeLogGroups"], resources: ["*"] }),
            new iam.PolicyStatement({
              actions: ["dynamodb:DeleteTable", "dynamodb:DescribeTable", "dynamodb:DescribeContinuousBackups", "dynamodb:ListTagsOfResource"],
              resources: [portalTable.tableArn, auditTable.tableArn],
            }),
            new iam.PolicyStatement({
              actions: ["s3:DeleteBucket", "s3:DeleteBucketPolicy", "s3:GetBucketPolicy", "s3:GetBucketLocation", "s3:GetBucketTagging", "s3:ListBucket"],
              resources: [catalogBucket.bucketArn, work.bucketArn],
            }),
            new iam.PolicyStatement({ actions: ["ecs:DeleteCluster", "ecs:DescribeClusters"], resources: [cluster.clusterArn] }),
            new iam.PolicyStatement({ actions: ["ecs:DeregisterTaskDefinition", "ecs:DescribeTaskDefinition"], resources: ["*"] }),
            new iam.PolicyStatement({
              actions: [
                "cognito-idp:Delete*",
                "cognito-idp:Describe*",
                "cognito-idp:AdminDeleteUser",
                "cognito-idp:AdminGetUser",
                "cognito-idp:Get*",
                "cognito-idp:List*",
              ],
              resources: [arn("cognito-idp", "userpool/*")],
            }),
            // The network: only what CloudFormation tagged as this stack's.
            new iam.PolicyStatement({ actions: ["ec2:Describe*"], resources: ["*"] }),
            new iam.PolicyStatement({
              actions: [
                "ec2:DeleteVpc",
                "ec2:DeleteSubnet",
                "ec2:DeleteRouteTable",
                "ec2:DeleteRoute",
                "ec2:DisassociateRouteTable",
                "ec2:DeleteInternetGateway",
                "ec2:DetachInternetGateway",
                "ec2:DeleteSecurityGroup",
                "ec2:RevokeSecurityGroupEgress",
                "ec2:RevokeSecurityGroupIngress",
                "ec2:DeleteVpcEndpoints",
              ],
              resources: ["*"],
              conditions: ownedByStack,
            }),
            new iam.PolicyStatement({
              actions: ["apigateway:DELETE", "apigateway:GET"],
              resources: [
                Fn.join("", ["arn:", Aws.PARTITION, ":apigateway:", Aws.REGION, "::/apis/", api.apiId]),
                Fn.join("", ["arn:", Aws.PARTITION, ":apigateway:", Aws.REGION, "::/apis/", api.apiId, "/*"]),
              ],
            }),
            // CloudFront: the distribution is disabled, then deleted; its policies, key group, key and OAC after it.
            new iam.PolicyStatement({
              actions: [
                "cloudfront:GetDistribution",
                "cloudfront:GetDistributionConfig",
                "cloudfront:UpdateDistribution",
                "cloudfront:DeleteDistribution",
                "cloudfront:ListTagsForResource",
              ],
              resources: [props.distributionArn],
            }),
            new iam.PolicyStatement({
              actions: [
                "cloudfront:DeleteCachePolicy",
                "cloudfront:GetCachePolicy",
                "cloudfront:DeleteResponseHeadersPolicy",
                "cloudfront:GetResponseHeadersPolicy",
                "cloudfront:DeleteOriginAccessControl",
                "cloudfront:GetOriginAccessControl",
              ],
              resources: [Fn.join("", ["arn:", Aws.PARTITION, ":cloudfront::", Aws.ACCOUNT_ID, ":*"])],
            }),
            // Key group and public key actions take no resource ARN, so IAM only matches them on "*" (an ARN pattern was
            // refused on staging). The role is still CloudFormation's alone, and only for deleting this stack.
            new iam.PolicyStatement({
              actions: ["cloudfront:DeleteKeyGroup", "cloudfront:GetKeyGroup", "cloudfront:DeletePublicKey", "cloudfront:GetPublicKey"],
              resources: ["*"],
            }),
          ],
        }),
      },
    });
    removerRole.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const removerLogs = new logs.LogGroup(this, "SiteRemoverLogs", {
      logGroupName: logGroupName("site-remover"),
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const remover = new lambda.Function(this, "SiteRemover", {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: "index.handler",
      code: lambda.Code.fromInline(readFileSync(new URL("./site_remover.py", import.meta.url), "utf8")),
      timeout: Duration.minutes(15),
      memorySize: 256,
      logGroup: removerLogs,
      description: "Regolith Delete site: deletes the catalog when asked, then the stack.",
      environment: { STACK_ID: Aws.STACK_ID, CATALOG_BUCKET: catalogBucket.bucketName, SERVICE_ROLE_ARN: removerRole.roleArn },
    });
    logsToOwnGroupOnly(remover.role, removerLogs);
    remover.addToRolePolicy(new iam.PolicyStatement({ actions: ["cloudformation:DeleteStack", "cloudformation:DescribeStacks"], resources: [Aws.STACK_ID] }));
    remover.addToRolePolicy(new iam.PolicyStatement({ actions: ["iam:PassRole"], resources: [removerRole.roleArn] }));
    remover.addToRolePolicy(new iam.PolicyStatement({ actions: ["s3:GetBucketTagging", "s3:PutBucketTagging"], resources: [catalogBucket.bucketArn] }));
    remover.grantInvoke(fn);
    fn.addEnvironment("SITE_REMOVER", remover.functionName);
    fn.addEnvironment("CATALOG_ON_DELETE", props.catalogOnDelete);

    // CloudFront forwards the Authorization header only when it is part of the cache key, and a cache key needs a
    // TTL above zero. The API answers `Cache-Control: no-store` to anyone with a token, so nothing of theirs is kept;
    // signed-out reads say `s-maxage=60` and are shared by every visitor for a minute (docs/traffic.md).
    const apiCache = new cloudfront.CachePolicy(this, "ApiCachePolicy", {
      cachePolicyName: Fn.join("-", [Aws.STACK_NAME, Aws.REGION, "api"]),
      comment: "Regolith API: Authorization in the key; signed-out reads kept 60 s",
      defaultTtl: Duration.seconds(0),
      minTtl: Duration.seconds(0),
      maxTtl: Duration.seconds(60),
      headerBehavior: cloudfront.CacheHeaderBehavior.allowList("Authorization"),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.all(),
    });
    distribution.addBehavior(`/${API_PREFIX}/*`, new origins.HttpOrigin(this.apiDomain), {
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: apiCache,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
    });
  }

  /** Parameter logical ids, for the console's parameter groups. */
  readonly parameters: string[];
}
