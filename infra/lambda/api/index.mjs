// Regolith's Add Data API, behind CloudFront at /api/*. Every route needs a signed-in admin.
//
//   GET  /api/session        who is signed in, and whether they may add data
//   POST /api/uploads        presigned PUT URLs for the files a person is about to upload
//   POST /api/jobs           start an inspect or publish job (an ECS Fargate task running Portolan CLI)
//   GET  /api/jobs/{id}      the job's status document, written by the task as it goes
//
// No dependencies: plain Node.js, AWS calls signed by ./sigv4.mjs.
import { randomUUID } from "node:crypto";
import { AuthError, claimHas, createVerifier } from "./oidc.mjs";
import { lambdaCredentials, presign, signHeaders } from "./sigv4.mjs";

const MAX_FILES = 50;
const MAX_FILE_BYTES = 5 * 1024 ** 3; // one PUT
const FILE_RE = /^[^/\\\u0000-\u001f]{1,200}$/;
const JOB_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const SOURCES = ["upload", "url", "arcgis", "wfs", "carto", "external"];

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * The stack's AdminEmail is always an admin, whichever provider signs people in, so a new stack has someone who can add
 * data before any group exists. Only a verified email counts: an unverified one could be anybody's.
 */
export function isFirstAdmin(claims, adminEmail) {
  if (!adminEmail || typeof claims.email !== "string") return false;
  const verified = claims.email_verified === true || claims.email_verified === "true";
  return verified && claims.email.trim().toLowerCase() === adminEmail.trim().toLowerCase();
}

/** The settings the stack passes in, read once. */
export function settingsFrom(env = process.env) {
  return {
    region: env.AWS_REGION,
    issuer: env.OIDC_ISSUER,
    clientId: env.OIDC_CLIENT_ID,
    adminClaim: env.ADMIN_CLAIM,
    adminValue: env.ADMIN_VALUE,
    adminEmail: env.ADMIN_EMAIL,
    workBucket: env.WORK_BUCKET,
    cluster: env.CLUSTER_ARN,
    taskDefinition: env.TASK_DEFINITION_ARN,
    subnets: (env.SUBNETS ?? "").split(",").filter(Boolean),
    securityGroup: env.SECURITY_GROUP,
    containerName: env.CONTAINER_NAME ?? "ingest",
  };
}

/** The AWS calls, made with fetch and SigV4. Replaced by fakes in tests. */
export function awsClient(settings, fetchFn = fetch, credentials = () => lambdaCredentials()) {
  const s3Host = `${settings.workBucket}.s3.${settings.region}.amazonaws.com`;
  async function call(method, host, path, service, body = "", headers = {}) {
    const signed = signHeaders({ method, host, path, region: settings.region, service, credentials: credentials(), body, headers });
    return fetchFn(`https://${host}${path}`, { method, headers: signed, body: body || undefined });
  }
  const keyPath = (key) => "/" + key.split("/").map(encodeURIComponent).join("/");
  return {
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

function json(status, body) {
  return { statusCode: status, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(body) };
}

function parseBody(event) {
  if (!event.body) return {};
  if (event.body.length > 64 * 1024) throw new HttpError(413, "The request is too large");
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
  async function admin(event) {
    const claims = await verify(bearer(event.headers));
    const isAdmin = isFirstAdmin(claims, settings.adminEmail) || !settings.adminClaim || claimHas(claims, settings.adminClaim, settings.adminValue ?? "");
    return { claims, isAdmin };
  }

  const routes = {
    "GET /api/session": async (event) => {
      const { claims, isAdmin } = await admin(event);
      return { user: personOf(claims), admin: isAdmin };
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
      const id = randomUUID();
      const person = personOf(who.claims);
      const details = typeof body.details === "object" && body.details ? body.details : {};
      // The publisher is whoever is signed in. The browser can't name someone else.
      const publisher = person.name
        ? { name: person.name, ...(person.email ? { email: person.email } : {}), ...(person.picture ? { logo: person.picture } : {}) }
        : undefined;
      const job = {
        id,
        kind: body.kind,
        source: body.source,
        target: body.target ?? {},
        details: { ...details, publisher },
        requestedBy: person.sub,
        requested: now().toISOString(),
      };
      await aws.putJson(`jobs/${id}/job.json`, job);
      await aws.putJson(`jobs/${id}/status.json`, {
        id,
        kind: job.kind,
        state: "queued",
        steps: [],
        result: {},
        error: "",
        log: [],
        updated: now().toISOString(),
      });
      try {
        await aws.runTask(id);
      } catch (e) {
        console.error(e);
        await aws.putJson(`jobs/${id}/status.json`, {
          id,
          kind: job.kind,
          state: "failed",
          steps: [],
          result: {},
          error: "The job could not start. Try again in a minute.",
          log: [],
          updated: now().toISOString(),
        });
        throw new HttpError(503, "The job could not start. Try again in a minute.");
      }
      return { id };
    },
  };

  return async function handler(event) {
    const method = event.requestContext?.http?.method ?? event.httpMethod;
    const path = (event.rawPath ?? event.path ?? "").replace(/\/+$/, "");
    if (!verify) return json(503, { error: "Add Data is off: this stack has no sign-in (SignIn=None). Publish with Portolan CLI." });
    try {
      if (method === "GET" && path === "/api/session") return json(200, await routes["GET /api/session"](event));
      const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(path);
      const route = routes[`${method} ${path}`];
      if (!route && !(method === "GET" && jobMatch)) return json(404, { error: "Not found" });
      const who = await admin(event);
      if (!who.isAdmin) throw new HttpError(403, "Your account may view the catalog but not add data. Ask an admin to add you to the admins group.");
      if (jobMatch) {
        if (!JOB_ID_RE.test(jobMatch[1])) throw new HttpError(400, "Not a job id");
        const status = await aws.getJson(`jobs/${jobMatch[1]}/status.json`);
        if (!status) throw new HttpError(404, "No such job");
        return json(200, status);
      }
      return json(200, await route(event, who));
    } catch (e) {
      if (e instanceof HttpError || e instanceof AuthError) return json(e.status, { error: e.message });
      console.error(e);
      return json(500, { error: "Something went wrong on our side." });
    }
  };
}

let cached;
export const handler = (event) => (cached ??= createHandler())(event);
