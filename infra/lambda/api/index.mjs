// Regolith's API, behind CloudFront at /api/*. Every route needs a signed-in member; Add Data needs a role that may
// add content. Who is a member, and what their role allows, is the portal's own data (./portal.mjs), not the token's.
//
//   GET  /catalog/**catalog.json  the catalog as this visitor may see it: datasets shared more narrowly than with
//                            everyone are left out for people they aren't shared with (./listing.mjs)
//   GET  /api/session        who is signed in, and whether they may add data
//   *    /api/portal/*       members, groups, sharing, featured content (regolith-ui's portal API)
//   *    /api/maps[/{id}]    saved web maps (regolith-ui's web map API); reading needs no sign-in for public maps
//   POST /api/uploads        presigned PUT URLs for the files a person is about to upload
//   POST /api/jobs           start an inspect or publish job (an ECS Fargate task running Portolan CLI); the portal
//                            routes start delete, restore and check jobs on the same task
//   GET  /api/jobs/{id}      the job's status document, written by the task as it goes
//   GET  /api/receipt        administrators: everything this stack made, live from CloudFormation (./receipt.mjs)
//   POST /api/site/delete    administrators: Delete site (Organization > Deployment), after the stack's name is typed
//
// Plain Node.js, AWS calls signed by ./sigv4.mjs; the portal rules come from regolith-ui/core, bundled at synth.
import { randomUUID } from "node:crypto";
import { AuthError, createVerifier } from "./oidc.mjs";
import { createMaps, MAP_ID_RE, MapsError } from "./maps.mjs";
import {
  BASEMAP_UPLOAD,
  CATALOG_EDIT,
  CATALOG_HEALTH,
  CATALOG_JOB,
  CATALOG_USAGE,
  ACTIVITY_ARCHIVE,
  FILE_LINKS,
  createPortal,
  matchPortalRoute,
  MEMBER_REMOVED,
  PortalHttpError,
  STYLE_SAVE,
  THUMBNAIL_SAVE,
} from "./portal.mjs";
import { CatalogEditError, createCatalogEditor } from "./catalog-edit.mjs";
import { catalogKeyOf, hiddenCandidates, listedCatalog } from "./listing.mjs";
import { createProtection, protectedKey, withProtected } from "./protect.mjs";
import { COOKIE_LIFETIME_S, RESTRICTED_PREFIX } from "./cookies.mjs";
import { buildReceipt } from "./receipt.mjs";
import { createAuditLog, mergeActivity } from "./audit.mjs";
import { createTokens, TOKEN_PREFIX, TokenError } from "./tokens.mjs";
import { canonicalQuery, lambdaCredentials, presign, signHeaders } from "./sigv4.mjs";

const MAX_FILES = 50;
const MAX_FILE_BYTES = 5 * 1024 ** 3; // one PUT
const FILE_RE = /^[^/\\\u0000-\u001f]{1,200}$/;
const JOB_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const SOURCES = ["upload", "url", "arcgis", "wfs", "carto", "external"];

const LIMIT_MESSAGE = "Not sent: the sign-in emails for today have run out. Try again tomorrow, or give the user pool your own email sending.";

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The settings the stack passes in, read once. */
export function settingsFrom(env = process.env) {
  return {
    region: env.AWS_REGION,
    issuer: env.OIDC_ISSUER,
    clientId: env.OIDC_CLIENT_ID,
    adminEmail: env.ADMIN_EMAIL,
    portalTable: env.PORTAL_TABLE,
    auditTable: env.AUDIT_TABLE,
    activityRetentionDays: Number(env.ACTIVITY_RETENTION_DAYS) || 0,
    userPoolId: env.USER_POOL_ID,
    workBucket: env.WORK_BUCKET,
    cluster: env.CLUSTER_ARN,
    taskDefinition: env.TASK_DEFINITION_ARN,
    subnets: (env.SUBNETS ?? "").split(",").filter(Boolean),
    securityGroup: env.SECURITY_GROUP,
    containerName: env.CONTAINER_NAME ?? "ingest",
    stackId: env.STACK_ID,
    version: env.REGOLITH_VERSION,
    catalogBucket: env.CATALOG_BUCKET,
    catalogPrefix: env.CATALOG_PREFIX ?? "catalog",
    basemapsPrefix: env.BASEMAPS_PREFIX ?? "basemaps",
    distributionId: env.DISTRIBUTION_ID,
    siteRemover: env.SITE_REMOVER,
    catalogOnDelete: env.CATALOG_ON_DELETE ?? "Retain",
    // Protected datasets: the SSM parameter holding the cookie signing key, and the CloudFront public key's id.
    cookieKeyParameter: env.COOKIE_KEY_PARAMETER,
    cookieKeyPairId: env.COOKIE_KEY_PAIR_ID,
  };
}

/** The deployment id every resource is tagged with (regolith:deployment): the last part of the stack's ARN. */
export function deploymentIdOf(stackId) {
  return String(stackId ?? "").split("/")[2] ?? "";
}

/** The stack's name, from its id (arn:aws:cloudformation:region:account:stack/<name>/<uuid>). */
export function stackNameOf(stackId) {
  return String(stackId ?? "").split("/")[1] ?? "";
}

/** The stack's page in the CloudFormation console: to watch Delete site, or to delete by hand if it ever stops. */
export function consoleUrlOf(stackId, region) {
  return `https://${region}.console.aws.amazon.com/cloudformation/home?region=${region}#/stacks/stackinfo?stackId=${encodeURIComponent(stackId)}`;
}

/** Text from an XML element (S3's list answer): the five escapes S3 uses. */
function decodeXml(text) {
  return text.replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[e]);
}

/** The AWS calls, made with fetch and SigV4. Replaced by fakes in tests. */
export function awsClient(settings, fetchFn = fetch, credentials = () => lambdaCredentials()) {
  const s3Host = `${settings.workBucket}.s3.${settings.region}.amazonaws.com`;
  const catalogHost = `${settings.catalogBucket}.s3.${settings.region}.amazonaws.com`;
  async function call(method, host, path, service, body = "", headers = {}, region = settings.region, query = {}) {
    const signed = signHeaders({ method, host, path, query, region, service, credentials: credentials(), body, headers });
    const qs = Object.keys(query).length ? `?${canonicalQuery(query)}` : "";
    return fetchFn(`https://${host}${path}${qs}`, { method, headers: signed, body: body || undefined });
  }
  const keyPath = (key) => "/" + key.split("/").map(encodeURIComponent).join("/");
  return {
    /** One DynamoDB JSON API call; answers the raw response (the portal store reads ok, status and json()). */
    dynamo(target, body) {
      return call("POST", `dynamodb.${settings.region}.amazonaws.com`, "/", "dynamodb", JSON.stringify(body), {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": `DynamoDB_20120810.${target}`,
      });
    },
    /** Cognito only: makes the invited person's sign-in; Cognito emails them a temporary password. */
    async inviteToUserPool(email, name) {
      const res = await call(
        "POST",
        `cognito-idp.${settings.region}.amazonaws.com`,
        "/",
        "cognito-idp",
        JSON.stringify({
          UserPoolId: settings.userPoolId,
          Username: email,
          UserAttributes: [{ Name: "email", Value: email }, { Name: "email_verified", Value: "true" }, ...(name ? [{ Name: "name", Value: name }] : [])],
          DesiredDeliveryMediums: ["EMAIL"],
        }),
        { "content-type": "application/x-amz-json-1.1", "x-amz-target": "AWSCognitoIdentityProviderService.AdminCreateUser" },
      );
      if (res.ok) return;
      const out = await res.json().catch(() => ({}));
      // Already has a sign-in (invited before, or removed and invited again): the portal record is what changed.
      if (String(out.__type).endsWith("UsernameExistsException")) return;
      throw new Error(`AdminCreateUser: ${res.status} ${out.__type ?? ""}`);
    },
    /** Cognito only: deletes a sign-in (the caller's own, on Delete account). The pool takes the sub as the user name. */
    async deleteFromUserPool(sub) {
      const res = await call(
        "POST",
        `cognito-idp.${settings.region}.amazonaws.com`,
        "/",
        "cognito-idp",
        JSON.stringify({ UserPoolId: settings.userPoolId, Username: sub }),
        { "content-type": "application/x-amz-json-1.1", "x-amz-target": "AWSCognitoIdentityProviderService.AdminDeleteUser" },
      );
      if (res.ok) return;
      const out = await res.json().catch(() => ({}));
      if (String(out.__type).endsWith("UserNotFoundException")) return;
      throw new Error(`AdminDeleteUser: ${res.status} ${out.__type ?? ""}`);
    },
    async getJson(key) {
      const res = await call("GET", s3Host, keyPath(key), "s3");
      if (res.status === 404 || res.status === 403) return null;
      if (!res.ok) throw new Error(`S3 GET ${key}: ${res.status}`);
      return res.json();
    },
    async putJson(key, doc) {
      const body = JSON.stringify(doc);
      const res = await call("PUT", s3Host, keyPath(key), "s3", body, { "content-type": "application/json", "cache-control": "no-store" });
      if (!res.ok) throw new Error(`S3 PUT ${key}: ${res.status} ${await res.text()}`);
    },
    async deleteJson(key) {
      const res = await call("DELETE", s3Host, keyPath(key), "s3");
      if (!res.ok && res.status !== 404) throw new Error(`S3 DELETE ${key}: ${res.status}`);
    },
    /** A catalog document (catalog bucket), or null when it isn't there. Item details edits only. */
    async getCatalogJson(key) {
      const res = await call("GET", catalogHost, keyPath(key), "s3");
      if (res.status === 404 || res.status === 403) return null;
      if (!res.ok) throw new Error(`S3 GET catalog ${key}: ${res.status}`);
      return res.json();
    },
    async putCatalogJson(key, doc) {
      const res = await call("PUT", catalogHost, keyPath(key), "s3", JSON.stringify(doc, null, 2), { "content-type": "application/json" });
      if (!res.ok) throw new Error(`S3 PUT catalog ${key}: ${res.status} ${await res.text()}`);
    },
    /** A dataset's picture (catalog bucket, <dataset>/thumbnails/ only): a new name each time, so it can be cached for good. */
    async putCatalogFile(key, bytes, contentType) {
      const res = await call("PUT", catalogHost, keyPath(key), "s3", bytes, {
        "content-type": contentType,
        "cache-control": "public, max-age=31536000, immutable",
      });
      if (!res.ok) throw new Error(`S3 PUT catalog ${key}: ${res.status} ${await res.text()}`);
    },
    /** Clears CloudFront's copies of these paths, so the edit shows at once. */
    async invalidate(paths) {
      const items = paths.map((p) => `<Path>${p.replace(/[<>&]/g, "")}</Path>`).join("");
      const ref = `regolith-api-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const body = `<?xml version="1.0" encoding="UTF-8"?><InvalidationBatch xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/"><Paths><Quantity>${paths.length}</Quantity><Items>${items}</Items></Paths><CallerReference>${ref}</CallerReference></InvalidationBatch>`;
      const path = `/2020-05-31/distribution/${encodeURIComponent(settings.distributionId)}/invalidation`;
      const res = await call("POST", "cloudfront.amazonaws.com", path, "cloudfront", body, { "content-type": "text/xml" }, "us-east-1");
      if (!res.ok) throw new Error(`CloudFront invalidation: ${res.status} ${(await res.text()).slice(0, 300)}`);
    },
    /** A presigned PUT into the catalog bucket (basemaps/ only: the function may write nowhere else with it). */
    catalogUploadUrl(key, contentType) {
      return presign({
        method: "PUT",
        host: catalogHost,
        path: keyPath(key),
        region: settings.region,
        credentials: credentials(),
        expires: 3600,
        headers: { "content-type": contentType },
      });
    },
    /** Keys and their last change under a prefix of the catalog bucket (first 1,000). */
    async listCatalog(prefix) {
      const res = await call("GET", catalogHost, "/", "s3", "", {}, settings.region, { "list-type": "2", prefix });
      if (!res.ok) throw new Error(`S3 list ${prefix}: ${res.status}`);
      const xml = await res.text();
      return [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((m) => ({
        key: decodeXml(/<Key>([\s\S]*?)<\/Key>/.exec(m[1])?.[1] ?? ""),
        modified: Date.parse(/<LastModified>([^<]*)<\/LastModified>/.exec(m[1])?.[1] ?? ""),
      }));
    },
    /** Keys under a prefix of the work bucket (first 1,000). */
    async listWork(prefix) {
      const res = await call("GET", s3Host, "/", "s3", "", {}, settings.region, { "list-type": "2", prefix });
      if (!res.ok) throw new Error(`S3 list ${prefix}: ${res.status}`);
      const xml = await res.text();
      return [...xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((m) => ({ key: decodeXml(m[1]) }));
    },
    /** A SecureString parameter's value (the cookie signing key). */
    async getParameter(name) {
      const res = await call("POST", `ssm.${settings.region}.amazonaws.com`, "/", "ssm", JSON.stringify({ Name: name, WithDecryption: true }), {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": "AmazonSSM.GetParameter",
      });
      if (!res.ok) throw new Error(`SSM GetParameter: ${res.status}`);
      return (await res.json()).Parameter.Value;
    },
    async deleteCatalogFile(key) {
      const res = await call("DELETE", catalogHost, keyPath(key), "s3");
      if (!res.ok && res.status !== 404) throw new Error(`S3 DELETE catalog ${key}: ${res.status}`);
    },
    uploadUrl(key, contentType) {
      return presign({
        method: "PUT",
        host: s3Host,
        path: keyPath(key),
        region: settings.region,
        credentials: credentials(),
        expires: 3600,
        headers: contentType ? { "content-type": contentType } : {},
      });
    },
    /** One CloudFormation query API call (read-only actions on this stack); answers the XML text. */
    async cloudformation(params) {
      const body = new URLSearchParams({ ...params, Version: "2010-05-15" }).toString();
      const res = await call("POST", `cloudformation.${settings.region}.amazonaws.com`, "/", "cloudformation", body, {
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`CloudFormation ${params.Action}: ${res.status} ${text.slice(0, 300)}`);
      return text;
    },
    /** Starts Delete site (lib/site_remover.py) without waiting: emptying a big catalog takes longer than a request. */
    async removeSite(payload) {
      const path = `/2015-03-31/functions/${encodeURIComponent(settings.siteRemover)}/invocations`;
      const res = await call("POST", `lambda.${settings.region}.amazonaws.com`, path, "lambda", JSON.stringify(payload), {
        "content-type": "application/json",
        "x-amz-invocation-type": "Event",
      });
      if (res.status !== 202) throw new Error(`Invoke site remover: ${res.status} ${(await res.text()).slice(0, 300)}`);
    },
    async runTask(jobId) {
      const host = `ecs.${settings.region}.amazonaws.com`;
      const body = JSON.stringify({
        cluster: settings.cluster,
        taskDefinition: settings.taskDefinition,
        launchType: "FARGATE",
        count: 1,
        networkConfiguration: { awsvpcConfiguration: { subnets: settings.subnets, securityGroups: [settings.securityGroup], assignPublicIp: "ENABLED" } },
        overrides: { containerOverrides: [{ name: settings.containerName, environment: [{ name: "JOB_ID", value: jobId }] }] },
        startedBy: `regolith-${jobId}`.slice(0, 36),
      });
      const res = await call("POST", host, "/", "ecs", body, {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": "AmazonEC2ContainerServiceV20141113.RunTask",
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || (out.failures ?? []).length) throw new Error(`RunTask: ${res.status} ${JSON.stringify(out.failures ?? out)}`);
      return out.tasks?.[0]?.taskArn;
    },
  };
}

function bearer(headers) {
  const h = headers?.authorization ?? headers?.Authorization ?? "";
  return h.startsWith("Bearer ") ? h.slice(7) : "";
}

/** decodeURIComponent that answers 400 for a malformed %-escape instead of failing the request with a 500. */
export function decodeComponent(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    throw new HttpError(400, "The address is not valid");
  }
}

function json(status, body) {
  return { statusCode: status, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(body) };
}

function parseBody(event, limit = 64 * 1024) {
  if (!event.body) return {};
  if (event.body.length > limit) throw new HttpError(413, "The request is too large");
  try {
    return JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body);
  } catch {
    throw new HttpError(400, "The request is not JSON");
  }
}

/** Who the person is, for the job record and the dataset's "Published by". */
function personOf(claims) {
  const name =
    claims.name ??
    ([claims.given_name, claims.family_name].filter(Boolean).join(" ") ||
      claims.preferred_username ||
      claims.email ||
      claims.username ||
      claims["cognito:username"]);
  return {
    sub: String(claims.sub ?? ""),
    name: name ? String(name) : "",
    email: claims.email ? String(claims.email) : "",
    picture: claims.picture ? String(claims.picture) : "",
  };
}

export function createHandler({ settings = settingsFrom(), verify, aws = awsClient(settings), now = () => new Date() } = {}) {
  verify ??= settings.issuer ? createVerifier({ issuer: settings.issuer, clientId: settings.clientId }) : null;
  const dynamo = (target, body) => aws.dynamo(target, body);
  // Every activity entry, kept past the portal's latest 300 (stacks from before it have no table: the 300 only).
  const audit = settings.auditTable ? createAuditLog({ call: dynamo, table: settings.auditTable, now, retentionDays: settings.activityRetentionDays }) : null;
  const portal = createPortal({ call: dynamo, table: settings.portalTable, adminEmail: settings.adminEmail, audit });
  // Access tokens (tokens.mjs) stand in for a sign-in token wherever one is checked: the portal, web maps, the catalog.
  const tokens = createTokens({ call: dynamo, table: settings.portalTable, now });
  if (verify) {
    const signIn = verify;
    verify = Object.assign((token) => (String(token).startsWith(TOKEN_PREFIX) ? tokens.verify(token) : signIn(token)), { userinfo: signIn.userinfo });
  }

  /**
   * Runs fn for the person behind the request. A first sign-in is matched by verified email, which many providers
   * (Cognito among them) leave out of access tokens: then the provider's UserInfo supplies it, once, and the member is
   * matched by sub from then on.
   */
  async function runAs(event, fn) {
    const token = bearer(event.headers);
    let claims = await verify(token);
    let out = await portal.run(claims, fn);
    if (!out.member && !claims.email && claims.via !== "token" && verify.userinfo) {
      const info = await verify.userinfo(token, claims.sub);
      if (info.email) {
        claims = { ...info, ...claims, email: info.email, email_verified: info.email_verified };
        out = await portal.run(claims, fn);
      }
    }
    return { ...out, claims };
  }

  /**
   * Writes a job and its first status, then starts the ingest task on it. A task that can't start leaves a failed
   * status behind and throws 503.
   */
  async function startJob(job) {
    await aws.putJson(`jobs/${job.id}/job.json`, job);
    const status = (state, error = "") => ({ id: job.id, kind: job.kind, state, steps: [], result: {}, error, log: [], updated: now().toISOString() });
    await aws.putJson(`jobs/${job.id}/status.json`, status("queued"));
    try {
      await aws.runTask(job.id);
    } catch (e) {
      console.error(e);
      await aws.putJson(`jobs/${job.id}/status.json`, status("failed", "The job could not start. Try again in a minute."));
      throw new HttpError(503, "The job could not start. Try again in a minute.");
    }
    return job.id;
  }

  /** Adds one line to the activity log as the caller (a publish, a restore), after the work itself. Best effort. */
  async function record(event, action, target, detail) {
    try {
      await runAs(event, async (engine) => engine.record(action, target, detail));
    } catch (e) {
      console.error(e);
    }
  }

  /**
   * Records a newly published dataset as the caller's item (engine.addItem, which also logs item.add). False when it
   * already has a record or the caller's role can't own it: the caller then logs the publish as before.
   */
  async function own(event, id, title) {
    try {
      await runAs(event, async (engine) => engine.addItem(id, { access: "public", title }));
      return true;
    } catch (e) {
      if (!(e?.name === "PortalError" && e.status === 409)) console.error(e);
      return false;
    }
  }

  /** A dataset's catalog job (delete, restore): its place in the catalog, then the worker does the rest. */
  async function datasetJob(event, member, { id, kind, version }) {
    const where = await catalogEditor.locate(id);
    if (!where) throw new CatalogEditError(404, "That dataset isn't in the catalog.");
    const restricted = where.key.startsWith(`${RESTRICTED_PREFIX}/`);
    const prefix = restricted ? `${RESTRICTED_PREFIX}/` : `${settings.catalogPrefix ?? "catalog"}/`;
    const dir = where.key.slice(prefix.length, -"/collection.json".length);
    const job = {
      id: randomUUID(),
      kind,
      source: { type: "catalog" },
      target: {
        collection: String(where.doc.id ?? ""),
        path: dir,
        parentKey: where.parentKey,
        ...(restricted ? { area: "restricted" } : {}),
        ...(version ? { version } : {}),
      },
      requestedBy: member.id,
      requested: now().toISOString(),
    };
    await startJob(job);
    const name = typeof where.doc.title === "string" ? where.doc.title : id;
    if (kind === "delete") {
      // The portal forgets the dataset too (its sharing, its place in groups and featured content).
      await runAs(event, async (engine) => {
        if (engine.canEditItem(id)) await engine.removeItem(id);
        else engine.record("item.delete", { id, name, kind: "item" });
      });
    } else await record(event, "item.restore", { id, name, kind: "item" }, version);
    return job.id;
  }

  /** The last catalog check (health/latest.json), with a check whose task died reported as failed. */
  async function catalogHealth() {
    const doc = (await aws.getJson("health/latest.json")) ?? { checked: null, state: "idle", findings: [] };
    if (doc.state === "running" && doc.job) {
      const status = await aws.getJson(`jobs/${doc.job}/status.json`);
      if (status?.state === "failed") return { ...doc, state: "failed", error: status.error || "The check didn't finish." };
    }
    const { job, ...report } = doc;
    void job;
    return report;
  }

  /** Starts a catalog check unless one started less than 20 minutes ago is still running. */
  async function startCheck(member) {
    const doc = (await aws.getJson("health/latest.json")) ?? { checked: null, state: "idle", findings: [] };
    const fresh = doc.state === "running" && Date.parse(doc.started ?? "") > now().getTime() - 20 * 60 * 1000;
    if (fresh) return catalogHealth();
    const id = randomUUID();
    await aws.putJson("health/latest.json", { ...doc, state: "running", job: id, started: now().toISOString(), error: undefined });
    try {
      await startJob({ id, kind: "check", source: { type: "catalog" }, target: {}, requestedBy: member.id, requested: now().toISOString() });
    } catch (e) {
      await aws.putJson("health/latest.json", { ...doc, state: "failed", error: "The check could not start. Try again in a minute." });
      throw e;
    }
    return catalogHealth();
  }

  /** How much the catalog holds, from its root versions.json (Portolan keeps each collection's size there). */
  async function usage(counts) {
    const prefix = settings.catalogPrefix ?? "catalog";
    const versions = await aws.getCatalogJson(`${prefix}/versions.json`).catch(() => null);
    const collections = versions && typeof versions.collections === "object" ? Object.values(versions.collections) : [];
    const storageBytes = collections.reduce((n, c) => n + (Number.isFinite(c?.total_size_bytes) ? c.total_size_bytes : 0), 0);
    return {
      ...counts,
      ...(versions ? { datasets: collections.length, storageBytes } : {}),
      billingHref: "https://console.aws.amazon.com/billing/home#/bills",
    };
  }

  const maps = createMaps({ portal, aws, now });
  const protection = createProtection(aws, settings);
  const catalogEditor = createCatalogEditor(aws, {
    prefix: settings.catalogPrefix ?? "catalog",
    now,
    protectedKeys: async () => (verify ? [...(await protection.records()).values()].filter((r) => r.state === "protected").map(protectedKey) : []),
  });

  /** Saved web maps. Reading works signed out (public maps only); a token that is there must be valid. */
  async function mapsRoute(event, method, subPath) {
    try {
      const token = bearer(event.headers);
      const claims = token ? await verify(token) : null;
      const id = subPath.startsWith("/") ? decodeComponent(subPath.slice(1)) : "";
      if (id.includes("/")) return json(404, { message: "Not found" });
      let value;
      if (method === "GET" && !id) value = { maps: await maps.list(claims) };
      else if (method === "GET") value = await maps.get(claims, id);
      else if (method === "POST" && !id) value = await maps.create(claims, parseBody(event));
      else if (method === "PUT" && id) value = await maps.update(claims, id, parseBody(event));
      else if (method === "DELETE" && id) {
        await maps.remove(claims, id);
        return { statusCode: 204, headers: { "cache-control": "no-store" }, body: "" };
      } else return json(404, { message: "Not found" });
      return json(200, value);
    } catch (e) {
      const status = e instanceof MapsError || e instanceof HttpError || e instanceof AuthError || e?.name === "PortalError" ? e.status : 0;
      if (status) return json(status, { message: e.message });
      if (typeof e?.status === "number" && e.status >= 400) return json(e.status, { message: e.message });
      console.error(e);
      return json(500, { message: "Something went wrong on our side." });
    }
  }

  /** The signed-in person: token claims, their portal membership (null if none) and whether they may add data. */
  async function admin(event) {
    const { claims, member, value: self } = await runAs(event, (engine) => engine.me());
    const isAdmin = !!self && self.privileges.includes("content:create");
    return { claims, member, isAdmin };
  }

  /**
   * Cognito sign-ins for newly invited members, a few at a time. Rows whose sign-in failed become { ok: false } in
   * place; returns them (with their user) so the caller can take the invitations back. Once Cognito's email limit is
   * reached (50 a day without the account's own email setup), the rest aren't tried.
   */
  async function createSignIns(outcomes) {
    const failed = [];
    const todo = outcomes.map((o, i) => [o, i]).filter(([o]) => o.ok);
    let limited = false;
    const fail = (i, message) => {
      failed.push(outcomes[i]);
      outcomes[i] = { email: outcomes[i].email, ok: false, message, status: 502 };
    };
    const worker = async () => {
      for (let next = todo.shift(); next; next = todo.shift()) {
        const [o, i] = next;
        if (limited) {
          fail(i, LIMIT_MESSAGE);
          continue;
        }
        try {
          await aws.inviteToUserPool(o.email, o.user.name);
        } catch (e) {
          if (String(e?.message).includes("LimitExceededException")) {
            limited = true;
            fail(i, LIMIT_MESSAGE);
          } else {
            console.error(e);
            fail(i, "The sign-in email couldn't be sent. Try this one again.");
          }
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    return failed;
  }

  /** Removes files in basemaps/ that the site's basemaps no longer name, once they are a day old. */
  async function sweepBasemaps() {
    const { value: featured } = await portal.view(null, (engine) => engine.getFeatured());
    const named = new Set(
      (featured?.map?.basemaps ?? []).flatMap((b) => (typeof b?.url === "string" && b.url.startsWith(`/${settings.basemapsPrefix}/`) ? [b.url.slice(1)] : [])),
    );
    const files = await aws.listCatalog(`${settings.basemapsPrefix}/`);
    const old = now().getTime() - 24 * 3600 * 1000;
    for (const f of files) if (!named.has(f.key) && f.modified < old) await aws.deleteCatalogFile(f.key);
  }

  /**
   * A catalog document, without the datasets this visitor may not find (./listing.mjs). Signed out, or with a token
   * that names no member, it is the catalog everyone sees. Without sign-in (SignIn=None) nothing is shared narrowly.
   */
  async function catalogRoute(event, key) {
    try {
      const getJson = (k) => aws.getCatalogJson(k);
      let candidates = [];
      let canSee = () => true;
      let member = false;
      if (verify) {
        const { state } = await portal.store.load();
        candidates = hiddenCandidates(state);
        if (candidates.length) {
          let found = null;
          if (bearer(event.headers)) {
            try {
              const out = await runAs(event, (engine) => (id) => engine.canSeeItem(id));
              if (out.member) found = out.value;
            } catch (e) {
              // An expired or foreign token reads the catalog as a visitor would.
              if (!(e instanceof AuthError)) throw e;
            }
          }
          canSee = found ?? (await portal.view(null, (engine) => (id) => engine.canSeeItem(id))).value;
          member = !!found;
        }
      }
      let doc = await listedCatalog({ key, getJson, canSee, candidates });
      if (!doc) return json(404, { message: "Not found" });
      if (!member) return json(200, doc);
      // A member also gets the protected datasets they may see, linked where they used to be, and the cookies that
      // open their files. Without the cookies the links still show, and the files answer 403.
      const visible = await protection.visible(canSee);
      doc = withProtected(doc, key, visible);
      const cookies = await protection.cookies(visible).catch((e) => (console.error("cookies", e), []));
      return { ...json(200, doc), ...(cookies.length ? { cookies } : {}) };
    } catch (e) {
      console.error(e);
      return json(503, { message: "The catalog couldn't be read. Try again in a minute." });
    }
  }

  /**
   * Cookies for the protected datasets the caller may see (GET, which the viewer repeats before they run out), or
   * cookies that clear them all (DELETE, on sign-out; no sign-in needed).
   */
  async function access(event, method) {
    if (method === "DELETE") return { statusCode: 204, headers: { "cache-control": "no-store" }, body: "", cookies: await protection.clearCookies() };
    const { member, value: canSee } = await runAs(event, (engine) => (id) => engine.canSeeItem(id));
    if (!member) throw new HttpError(401, "You're signed in, but not a member of this organization. Ask an administrator to invite you.");
    const visible = await protection.visible(canSee);
    const cookies = await protection.cookies(visible);
    return { ...json(200, { datasets: visible.length, expiresIn: visible.length ? COOKIE_LIFETIME_S : 0 }), ...(cookies.length ? { cookies } : {}) };
  }

  /**
   * What the share dialog needs to know about a dataset's files: whether they're protected, and whether a move is under
   * way. A move whose job failed is shown as it was before, so the person can try again.
   */
  async function filesState(id) {
    const rec = await protection.record(id);
    if (!rec) return { filesPublic: true, protectFiles: false };
    if (rec.state === "moving" && rec.job) {
      const status = await aws.getJson(`jobs/${rec.job}/status.json`);
      if (status?.state === "failed") {
        const was = rec.from === "protected";
        return { filesPublic: !was, protectFiles: was, filesFailed: true };
      }
    }
    return { filesPublic: false, protectFiles: true, ...(rec.state === "moving" ? { filesMoving: true } : {}) };
  }

  /**
   * After the portal saved a dataset's sharing: start moving its files when protection changes. Protected files need
   * the dataset to be shared narrowly; making it public opens them again.
   */
  /** Whether this change of sharing would move the files: true to protect, false to open, null for no move. */
  function moveWanted(body, before) {
    const keep = body?.protectFiles === undefined && body?.access !== "public";
    const want = body?.protectFiles === true && body?.access !== "public";
    return keep || want === before.protectFiles ? null : want;
  }

  async function protectAfterSharing(event, member, id, body, saved, before) {
    const want = body?.protectFiles === true && saved.access !== "public";
    if (before.filesMoving) return before;
    const keep = body?.protectFiles === undefined && saved.access !== "public";
    if (keep || want === before.protectFiles) return before;
    const where = await catalogEditor.locate(id);
    if (!where) throw new CatalogEditError(404, "That dataset isn't in the catalog.");
    const kind = want ? "protect" : "unprotect";
    const restricted = where.key.startsWith(`${RESTRICTED_PREFIX}/`);
    const prefix = restricted ? `${RESTRICTED_PREFIX}/` : `${settings.catalogPrefix ?? "catalog"}/`;
    const path = where.key.slice(prefix.length, -"/collection.json".length);
    const job = {
      id: randomUUID(),
      kind,
      source: { type: "catalog" },
      target: { collection: id, path, parentKey: where.parentKey, ...(restricted ? { area: "restricted" } : {}) },
      requestedBy: member.id,
      requested: now().toISOString(),
    };
    await protection.startMove(id, { path, job: job.id, from: want ? "public" : "protected", ...(where.parentKey ? { parentKey: where.parentKey } : {}) });
    await startJob(job);
    const name = typeof where.doc.title === "string" ? where.doc.title : id;
    await record(event, "item.share", { id, name, kind: "item" }, want ? "files protected" : "files opened");
    return { filesPublic: false, protectFiles: want, filesMoving: true };
  }

  /**
   * Account > Access tokens: the caller's own tokens. Made and revoked only while signed in, so a leaked token can't
   * make itself a successor.
   */
  async function tokensRoute(event, method, subPath) {
    try {
      const { member, claims } = await runAs(event, (engine) => engine.me());
      if (!member) return json(401, { message: "You're signed in, but not a member of this organization. Ask an administrator to invite you." });
      if (method === "GET" && subPath === "/me/tokens") return json(200, await tokens.list(member.id));
      if (claims.via === "token") return json(403, { message: "Make and revoke access tokens while signed in, not with a token." });
      if (method === "POST" && subPath === "/me/tokens") {
        const made = await tokens.create(member, claims, parseBody(event));
        await record(event, "token.create", { id: made.id, name: made.name });
        return json(200, made);
      }
      const id = method === "DELETE" ? decodeComponent(subPath.slice("/me/tokens/".length)) : "";
      if (!id || id.includes("/")) return json(404, { message: "Not found" });
      const name = await tokens.revoke(member.id, id);
      if (name === null) return json(404, { message: "You have no token by that id." });
      await record(event, "token.revoke", { id, name });
      return { statusCode: 204, headers: { "cache-control": "no-store" }, body: "" };
    } catch (e) {
      const status = e instanceof TokenError || e instanceof HttpError || e instanceof AuthError ? e.status : 0;
      if (status) return json(status, { message: e.message });
      console.error(e);
      return json(500, { message: "Something went wrong on our side." });
    }
  }

  async function portalRoute(event, method, subPath) {
    try {
      if (subPath === "/me/tokens" || subPath.startsWith("/me/tokens/")) return await tokensRoute(event, method, subPath);
      if (method === "DELETE" && subPath === "/me" && bearer(event.headers).startsWith(TOKEN_PREFIX)) {
        return json(403, { message: "Delete your account while signed in, not with a token." });
      }
      const route = matchPortalRoute(method, subPath);
      if (!route) return json(404, { message: "Not found" });
      // The home page and its featured datasets are for everyone: signed out, they are read as nobody (public only).
      if (method === "GET" && subPath === "/featured" && !bearer(event.headers)) {
        const { value } = await portal.view(null, (engine) => engine.getFeatured());
        return json(200, value);
      }
      // An item's owner shows on its page for everyone who may see the item, signed in or not.
      if (method === "GET" && (subPath === "/items/owners" || /^\/items\/.+\/owner$/.test(subPath)) && !bearer(event.headers)) {
        const { value } = await portal.view(null, (engine) => route.fn(engine, route.params, new URLSearchParams(), {}));
        return json(200, value);
      }
      // The home page and site brand may carry a small logo and tab icon inline (up to 40,000 characters each).
      const body =
        method === "GET" || method === "DELETE"
          ? {}
          : parseBody(event, subPath.endsWith("/thumbnail") ? 1536 * 1024 : subPath === "/featured" || subPath.endsWith("/styles") ? 256 * 1024 : undefined);
      const query = new URLSearchParams(event.rawQueryString ?? "");
      // Changing a dataset's sharing while its files move would leave the two out of step: refused before anything saves.
      const sharedDataset = method === "PUT" && /^\/items\/(.+)\/sharing$/.exec(subPath)?.[1];
      const filesBefore = sharedDataset && !MAP_ID_RE.test(decodeURIComponent(sharedDataset)) ? await filesState(decodeURIComponent(sharedDataset)) : null;
      if (filesBefore?.filesMoving && moveWanted(body, filesBefore) !== null) {
        return json(409, { message: "Its files are still moving. Try again in a minute." });
      }
      // Sharing a web map checks its layers, so the map comes along.
      const mapId = method === "PUT" && /^\/items\/(.+)\/sharing$/.exec(subPath)?.[1];
      const ctx = mapId && MAP_ID_RE.test(decodeURIComponent(mapId)) ? { mapDoc: await aws.getJson(`maps/${decodeURIComponent(mapId)}.json`) } : {};
      const { member, value } = await runAs(event, (engine) => route.fn(engine, route.params, query, body ?? {}, ctx));
      if (!member) return json(401, { message: "You're signed in, but not a member of this organization. Ask an administrator to invite you." });
      // A dataset's sharing also says what its files do, and may start moving them (protect.mjs).
      const sharingOf = /^\/items\/(.+)\/sharing$/.exec(subPath);
      if (sharingOf && value && typeof value === "object" && value.filesPublic === true) {
        const id = decodeURIComponent(sharingOf[1]);
        const files =
          method === "PUT" ? await protectAfterSharing(event, member, id, body, value, filesBefore ?? (await filesState(id))) : await filesState(id);
        return json(200, { ...value, ...files });
      }
      // Item details: the engine said yes; now write the dataset's collection.json.
      if (value && typeof value === "object" && CATALOG_EDIT in value) {
        const { id, details } = value[CATALOG_EDIT];
        const next = await catalogEditor.update(id, details);
        await record(event, "item.edit", { id, name: typeof next?.title === "string" ? next.title : id, kind: "item" });
        return { statusCode: 204, headers: { "cache-control": "no-store" }, body: "" };
      }
      if (value && typeof value === "object" && CATALOG_JOB in value) {
        const request = value[CATALOG_JOB];
        // A map the catalog publishes is one entry in the root catalog: it goes at once, with no worker job.
        if (request.kind === "delete" && !(await catalogEditor.locate(request.id))) {
          const title = await catalogEditor.deleteMap(request.id);
          if (title === null) throw new CatalogEditError(404, "That item isn't in the catalog.");
          await runAs(event, async (engine) => {
            // Its portal record (sharing, groups, featured) goes too, when it has one.
            if (engine.canEditItem(request.id)) await engine.removeItem(request.id);
            else engine.record("item.delete", { id: request.id, name: title, kind: "item" });
          });
          return { statusCode: 204, headers: { "cache-control": "no-store" }, body: "" };
        }
        const job = await datasetJob(event, member, request);
        return json(202, { job });
      }
      if (value && typeof value === "object" && STYLE_SAVE in value) {
        const { id, style } = value[STYLE_SAVE];
        const saved = await catalogEditor.saveStyle(id, style);
        await record(event, "item.style", { id, kind: "item" }, style.title);
        return json(200, saved);
      }
      if (value && typeof value === "object" && THUMBNAIL_SAVE in value) {
        const { id, contentType, bytes } = value[THUMBNAIL_SAVE];
        await catalogEditor.saveThumbnail(id, { contentType, bytes });
        await record(event, "item.edit", { id, kind: "item" }, "thumbnail");
        return { statusCode: 204, headers: { "cache-control": "no-store" }, body: "" };
      }
      if (value && typeof value === "object" && CATALOG_HEALTH in value) {
        return json(200, value[CATALOG_HEALTH] === "check" ? await startCheck(member) : await catalogHealth());
      }
      if (value && typeof value === "object" && CATALOG_USAGE in value) return json(200, await usage(value[CATALOG_USAGE]));
      if (value && typeof value === "object" && FILE_LINKS in value) {
        const { id, days } = value[FILE_LINKS];
        const rec = await protection.record(id);
        if (rec?.state !== "protected") return json(409, { message: "This dataset's files don't need sign-in: their plain links work." });
        const links = await protection.links(rec, days);
        if (!links) return json(501, { message: "This site can't sign links." });
        // A link outlives any change of sharing until it runs out, so who made one, and for how long, goes in the log.
        await record(event, "item.links", { id, kind: "item" }, String(days));
        return json(200, links);
      }
      if (value && typeof value === "object" && ACTIVITY_ARCHIVE in value) {
        const { since, kept } = value[ACTIVITY_ARCHIVE];
        if (!audit) return json(200, kept);
        try {
          return json(200, mergeActivity(kept, await audit.since(since)));
        } catch (e) {
          console.error(e);
          return json(200, kept);
        }
      }
      if (value && typeof value === "object" && BASEMAP_UPLOAD in value) {
        const key = `${settings.basemapsPrefix}/${randomUUID().slice(0, 8)}-${value[BASEMAP_UPLOAD].stem}.pmtiles`;
        const contentType = "application/octet-stream";
        await sweepBasemaps().catch((e) => console.error("basemap sweep", e));
        return json(200, { upload: aws.catalogUploadUrl(key, contentType), url: `/${key}`, headers: { "content-type": contentType } });
      }
      // Basemap files no saved basemap names any more go a day after they were uploaded (so one being added now stays).
      if (method === "PUT" && subPath === "/featured") await sweepBasemaps().catch((e) => console.error("basemap sweep", e));
      // After the portal saved the invitation: with Cognito, the person also needs a sign-in. With another provider,
      // the administrator creates it there; the portal matches it by verified email on first sign-in.
      if (method === "POST" && subPath === "/users" && settings.userPoolId) {
        try {
          await aws.inviteToUserPool(value.email, value.name);
        } catch (e) {
          console.error(e);
          return json(502, { message: "The invitation is saved, but the sign-in email couldn't be sent. Remove the invitation and try again." });
        }
      }
      // Bulk invite: each saved invitation needs its Cognito sign-in too. One that can't get one is taken back out of the
      // portal and reported on its row, so every invitation that stays has had its email sent.
      if (method === "POST" && subPath === "/users/bulk" && settings.userPoolId && Array.isArray(value)) {
        const undo = await createSignIns(value);
        if (undo.length) {
          const ids = new Set(undo.map((o) => o.user.id));
          await runAs(event, async (engine) => {
            for (const id of ids) await engine.removeUser(id).catch(() => undefined);
          });
        }
      }
      // An administrator removed someone: with Cognito, their sign-in goes too, so their email and password don't
      // stay in the pool. With another provider, the provider keeps its own accounts.
      if (value && typeof value === "object" && MEMBER_REMOVED in value) {
        // Their access tokens go with them. A token left behind can't act for anyone (it only matches its own
        // member), so a failure here is logged and the removal still stands.
        await tokens.revokeAll(value[MEMBER_REMOVED]).catch((e) => console.error("access tokens", e));
        if (settings.userPoolId) {
          try {
            await aws.deleteFromUserPool(value[MEMBER_REMOVED]);
          } catch (e) {
            console.error(e);
            return json(502, {
              message: "They're removed from the organization, but their sign-in couldn't be deleted. Delete it from the user pool in the AWS console.",
            });
          }
        }
        return { statusCode: 204, headers: { "cache-control": "no-store" }, body: "" };
      }
      // Delete account: the portal record is gone, and the person's access tokens with it.
      if (method === "DELETE" && subPath === "/me") await tokens.revokeAll(member.id).catch((e) => console.error("access tokens", e));
      // With Cognito the sign-in goes too, so the person can't sign back in.
      if (method === "DELETE" && subPath === "/me" && settings.userPoolId) {
        try {
          await aws.deleteFromUserPool(member.id);
        } catch (e) {
          console.error(e);
          return json(502, { message: "You have left the organization, but your sign-in couldn't be deleted. Ask an administrator to remove it." });
        }
      }
      return value === undefined ? { statusCode: 204, headers: { "cache-control": "no-store" }, body: "" } : json(200, value);
    } catch (e) {
      const status =
        e instanceof PortalHttpError || e instanceof CatalogEditError || e instanceof HttpError || e instanceof AuthError || e?.name === "PortalError"
          ? e.status
          : 0;
      if (status) return json(status, { message: e.message, ...(e instanceof PortalHttpError && e.extra ? e.extra : {}) });
      if (typeof e?.status === "number" && e.status >= 400) return json(e.status, { message: e.message });
      console.error(e);
      return json(500, { message: "Something went wrong on our side." });
    }
  }

  const routes = {
    "GET /api/session": async (event) => {
      const { claims, member, isAdmin } = await admin(event);
      const person = personOf(claims);
      return {
        user: { ...person, name: member?.name || person.name, email: member?.email || person.email },
        member: !!member,
        admin: isAdmin,
      };
    },

    "POST /api/uploads": async (event, who) => {
      const body = parseBody(event);
      const files = Array.isArray(body.files) ? body.files : [];
      if (!files.length) throw new HttpError(400, "Choose at least one file");
      if (files.length > MAX_FILES) throw new HttpError(400, `Add at most ${MAX_FILES} files at a time`);
      const names = new Set();
      for (const f of files) {
        if (!f || typeof f.name !== "string" || !FILE_RE.test(f.name) || f.name === "." || f.name === "..")
          throw new HttpError(400, "A file name is not usable");
        if (names.has(f.name)) throw new HttpError(400, `${f.name} is listed twice`);
        names.add(f.name);
        if (typeof f.size !== "number" || f.size < 0 || f.size > MAX_FILE_BYTES)
          throw new HttpError(400, `${f.name} is larger than 5 GB. Link to it instead, or split it.`);
      }
      const uploadId = randomUUID();
      void who;
      return {
        uploadId,
        files: files.map((f) => ({
          name: f.name,
          url: aws.uploadUrl(`uploads/${uploadId}/${f.name}`, "application/octet-stream"),
          headers: { "content-type": "application/octet-stream" },
        })),
      };
    },

    "POST /api/jobs": async (event, who) => {
      const body = parseBody(event);
      if (body.kind !== "inspect" && body.kind !== "publish") throw new HttpError(400, "kind must be inspect or publish");
      if (!SOURCES.includes(body.source?.type)) throw new HttpError(400, "Unknown source type");
      // Adding to or replacing a dataset changes it: only its owner or an administrator may, as with its details.
      const target = body.target && typeof body.target === "object" ? body.target : {};
      // A protected dataset's files live behind sign-in; a publish would put a public copy back. Open them first.
      if (body.kind === "publish" && typeof target.collection === "string" && (await protection.record(target.collection))) {
        throw new HttpError(409, 'This dataset\'s files are protected. Turn off "Protect its files too" in Share to add a new version, then turn it on again.');
      }
      if (body.kind === "publish" && (target.append || target.replace)) {
        const dataset = typeof target.collection === "string" ? target.collection : "";
        const { value: mayEdit } = await runAs(event, async (engine) => !!dataset && engine.canEditItemDetails(dataset));
        if (!mayEdit) throw new HttpError(403, "Only the dataset's owner or an administrator can add to it or replace it.");
      }
      const id = randomUUID();
      // The portal's record of the member is the reliable name: access tokens often carry none.
      const person = personOf({
        ...who.claims,
        ...(who.member?.name ? { name: who.member.name } : {}),
        ...(who.member?.email ? { email: who.member.email } : {}),
        ...(who.member?.imageUrl ? { picture: who.member.imageUrl } : {}),
      });
      const details = typeof body.details === "object" && body.details ? body.details : {};
      // The publisher is whoever is signed in. The browser can't name someone else. Their email stays out: the
      // catalog is public files, and a published address is a harvested one.
      const publisher = person.name ? { name: person.name, ...(person.picture ? { logo: person.picture } : {}) } : undefined;
      // The host is the organization, as its administrators describe it on Organization > Site.
      const { value: featured } = await portal.view(null, (engine) => engine.getFeatured());
      const profile = featured?.profile ?? {};
      const host = profile.name
        ? { name: profile.name, ...(profile.url ? { url: profile.url } : {}), ...(profile.email ? { email: profile.email } : {}) }
        : undefined;
      const job = {
        id,
        kind: body.kind,
        source: body.source,
        target,
        details: { ...details, publisher, ...(host ? { host } : {}) },
        requestedBy: person.sub,
        requested: now().toISOString(),
      };
      await startJob(job);
      return { id };
    },
  };

  return async function handler(event) {
    const res = await respond(event);
    return sharedForVisitors(event, res);
  };

  async function respond(event) {
    const method = event.requestContext?.http?.method ?? event.httpMethod;
    const path = (event.rawPath ?? event.path ?? "").replace(/\/+$/, "");
    const catalogKey = catalogKeyOf(path, settings.catalogPrefix ?? "catalog");
    // A browser's preflight for a catalog read with a token: CloudFront's response headers policy adds the CORS answer.
    if (catalogKey && method === "OPTIONS") return { statusCode: 204, headers: { "cache-control": "no-store" } };
    if (catalogKey && (method === "GET" || method === "HEAD")) return catalogRoute(event, catalogKey);
    const mapsPath = path === "/api/maps" || path.startsWith("/api/maps/");
    // Without sign-in there is no portal, so no saved maps: an empty list keeps the viewer's map list working.
    if (!verify && mapsPath && method === "GET" && path === "/api/maps") return json(200, { maps: [] });
    if (!verify) return json(503, { error: "Add Data is off: this stack has no sign-in (SignIn=None). Publish with Portolan CLI." });
    if (mapsPath) return mapsRoute(event, method, path.slice("/api/maps".length));
    if (path.startsWith("/api/portal/")) return portalRoute(event, method, path.slice("/api/portal".length));
    try {
      if (method === "GET" && path === "/api/session") return json(200, await routes["GET /api/session"](event));
      if (path === "/api/access" && (method === "GET" || method === "DELETE")) return await access(event, method);
      const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(path);
      if (method === "GET" && path === "/api/receipt") {
        // Names every bucket, role and key in the account's stack: administrators only.
        const { member, value: self } = await runAs(event, (engine) => engine.me());
        if (!member) throw new HttpError(401, "You're signed in, but not a member of this organization. Ask an administrator to invite you.");
        if (!self?.privileges.includes("portal:configure")) throw new HttpError(403, "Only administrators can see what the stack installed.");
        if (!settings.stackId) throw new HttpError(503, "This stack doesn't say which CloudFormation stack it is.");
        const receipt = await buildReceipt((params) => aws.cloudformation(params), settings.stackId, now());
        return json(200, {
          ...receipt,
          deployment: { id: deploymentIdOf(settings.stackId), version: settings.version ?? "" },
          consoleUrl: consoleUrlOf(settings.stackId, settings.region),
        });
      }
      if (method === "POST" && path === "/api/site/delete") {
        // Deletes the whole site: administrators only, and only with the stack's name typed back.
        const { member, value: self, claims } = await runAs(event, (engine) => engine.me());
        if (!member) throw new HttpError(401, "You're signed in, but not a member of this organization. Ask an administrator to invite you.");
        if (!self?.privileges.includes("portal:configure")) throw new HttpError(403, "Only administrators can delete the site.");
        if (!settings.stackId || !settings.siteRemover) throw new HttpError(503, "This stack can't delete itself. Delete it in the CloudFormation console.");
        const body = parseBody(event, 1024);
        const name = stackNameOf(settings.stackId);
        if (typeof body.confirm !== "string" || body.confirm.trim() !== name) throw new HttpError(400, `Type ${name} to confirm.`);
        if (typeof body.deleteData !== "boolean") throw new HttpError(400, "Say whether to delete the catalog too.");
        if (!body.deleteData && settings.catalogOnDelete === "Delete")
          throw new HttpError(409, "This site was installed to delete its catalog with it (CatalogOnDelete is Delete). Tick the box to go ahead.");
        console.log(JSON.stringify({ event: "site-delete", by: claims?.sub ?? "", deleteData: body.deleteData, stack: name }));
        await aws.removeSite({ deleteData: body.deleteData });
        return json(202, { consoleUrl: consoleUrlOf(settings.stackId, settings.region) });
      }
      const route = routes[`${method} ${path}`];
      if (!route && !(method === "GET" && jobMatch)) return json(404, { error: "Not found" });
      const who = await admin(event);
      if (!who.member) throw new HttpError(401, "You're signed in, but not a member of this organization. Ask an administrator to invite you.");
      if (!who.isAdmin) throw new HttpError(403, "Your role may view the catalog but not add data. Ask an administrator for the Publisher role.");
      if (jobMatch) {
        if (!JOB_ID_RE.test(jobMatch[1])) throw new HttpError(400, "Not a job id");
        const status = await aws.getJson(`jobs/${jobMatch[1]}/status.json`);
        if (!status) throw new HttpError(404, "No such job");
        // A finished publish goes in the activity log once, by the person following it.
        if (status.kind === "publish" && status.state === "succeeded" && !status.logged) {
          const job = await aws.getJson(`jobs/${jobMatch[1]}/job.json`);
          const target = job?.target ?? {};
          const action = target.append || target.replace ? "item.update" : "item.add";
          // The person who published a new dataset owns it, so they can edit, share and delete it later. It starts
          // public, as its files are (docs/sharing.md).
          const owner = !!job?.requestedBy && job.requestedBy === who.member.id;
          for (const d of status.result?.datasets ?? []) {
            if (typeof d?.id !== "string") continue;
            const name = typeof d.title === "string" ? d.title : d.id;
            if (action === "item.add" && owner && (await own(event, d.id, name))) continue;
            await record(event, action, { id: d.id, name, kind: "item" });
          }
          await aws.putJson(`jobs/${jobMatch[1]}/status.json`, { ...status, logged: true });
        }
        return json(200, status);
      }
      return json(200, await route(event, who));
    } catch (e) {
      if (e instanceof HttpError || e instanceof AuthError) return json(e.status, { error: e.message });
      console.error(e);
      return json(500, { error: "Something went wrong on our side." });
    }
  }
}

/** How long CloudFront may answer signed-out reads itself (docs/traffic.md). */
export const VISITOR_CACHE_SECONDS = 60;
const VISITOR_CACHEABLE = new Set([200, 401, 404]);

/**
 * A signed-out GET (the home page's featured datasets, public web maps, "sign in first") gets the same answer for
 * everyone, so CloudFront may keep it for a minute: a busy home page, or someone reloading it in a loop, then costs one
 * function call per edge location per minute instead of one per view. Browsers still ask each time (max-age=0), and
 * anything sent with a token stays no-store, since the cache key holds the Authorization header and nothing else of
 * the caller's.
 */
export function sharedForVisitors(event, res) {
  const method = event.requestContext?.http?.method ?? event.httpMethod;
  if ((method !== "GET" && method !== "HEAD") || bearer(event.headers) || event.headers?.authorization || event.headers?.Authorization) return res;
  if (!VISITOR_CACHEABLE.has(res.statusCode) || res.headers?.["cache-control"] !== "no-store" || res.headers?.["set-cookie"] || res.cookies?.length) return res;
  return { ...res, headers: { ...res.headers, "cache-control": `public, max-age=0, s-maxage=${VISITOR_CACHE_SECONDS}` } };
}

let cached;
export const handler = (event) => (cached ??= createHandler())(event);
