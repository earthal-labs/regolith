// AWS Signature Version 4, for the few AWS calls the API makes (S3 get/put, a presigned upload URL, ECS RunTask).
// Written out here so the function has no dependencies to package: it runs as plain files on the Node.js runtime.
import { createHash, createHmac } from "node:crypto";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

/** RFC 3986 encoding, as SigV4 wants it. Slashes stay in paths. */
export function encode(value, keepSlash = false) {
  const out = encodeURIComponent(value).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return keepSlash ? out.replace(/%2F/g, "/") : out;
}

function stamp(date) {
  const iso = date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  return { amzDate: iso, day: iso.slice(0, 8) };
}

function signingKey(secret, day, region, service) {
  return hmac(hmac(hmac(hmac("AWS4" + secret, day), region), service), "aws4_request");
}

export function canonicalQuery(params) {
  return Object.keys(params)
    .sort()
    .map((k) => `${encode(k)}=${encode(params[k])}`)
    .join("&");
}

/**
 * A presigned URL. `credentials` = { accessKeyId, secretAccessKey, sessionToken? }.
 * For S3, `path` is "/bucket/key" (path style) or "/key" with a virtual-hosted `host`.
 */
export function presign({ method = "GET", host, path, region, service = "s3", credentials, expires = 900, date = new Date(), headers = {} }) {
  const { amzDate, day } = stamp(date);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const allHeaders = { host, ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])) };
  const signedHeaders = Object.keys(allHeaders).sort().join(";");
  const params = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${credentials.accessKeyId}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expires),
    "X-Amz-SignedHeaders": signedHeaders,
    ...(credentials.sessionToken ? { "X-Amz-Security-Token": credentials.sessionToken } : {}),
  };
  const canonicalHeaders = Object.keys(allHeaders)
    .sort()
    .map((k) => `${k}:${allHeaders[k]}\n`)
    .join("");
  const canonical = [method, encode(path, true), canonicalQuery(params), canonicalHeaders, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, hash(canonical)].join("\n");
  const signature = createHmac("sha256", signingKey(credentials.secretAccessKey, day, region, service))
    .update(toSign)
    .digest("hex");
  return `https://${host}${encode(path, true)}?${canonicalQuery(params)}&X-Amz-Signature=${signature}`;
}

/** Headers for a signed request with a body. Returns the headers to send (host is set by fetch). */
export function signHeaders({ method, host, path, query = {}, region, service, credentials, body = "", headers = {}, date = new Date() }) {
  const { amzDate, day } = stamp(date);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const payloadHash = hash(body);
  const all = {
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])),
    host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    ...(credentials.sessionToken ? { "x-amz-security-token": credentials.sessionToken } : {}),
  };
  const names = Object.keys(all).sort();
  const canonical = [method, encode(path, true), canonicalQuery(query), names.map((k) => `${k}:${all[k]}\n`).join(""), names.join(";"), payloadHash].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, hash(canonical)].join("\n");
  const signature = createHmac("sha256", signingKey(credentials.secretAccessKey, day, region, service))
    .update(toSign)
    .digest("hex");
  const { host: _host, ...send } = all;
  void _host;
  return {
    ...send,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

/** The Lambda's own credentials, from the environment the runtime sets. */
export function lambdaCredentials(env = process.env) {
  return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN };
}
