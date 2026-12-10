import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
// Plain JavaScript, shipped to Lambda as is. Its inferred types are loose, so the tests call it through these.
import * as apiModule from "../lambda/api/index.mjs";
import * as oidcModule from "../lambda/api/oidc.mjs";

type Handler = (event: unknown) => Promise<{ statusCode: number; body: string }>;
type Verify = (token: string) => Promise<Record<string, unknown>>;
const createHandler = apiModule.createHandler as unknown as (options: Record<string, unknown>) => Handler;
const createVerifier = oidcModule.createVerifier as unknown as (options: { issuer: string; clientId: string; fetchFn: unknown }) => Verify;
const isFirstAdmin = apiModule.isFirstAdmin as unknown as (claims: Record<string, unknown>, adminEmail?: string) => boolean;
const claimHas = oidcModule.claimHas as unknown as (claims: Record<string, unknown>, path: string, value: string) => boolean;

const ISSUER = "https://id.example.org/realms/regolith";
const CLIENT = "regolith-viewer";

function provider() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
  const fetchFn = async (url: string) => {
    if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/certs` });
    if (url === `${ISSUER}/certs`) return Response.json({ keys: [jwk] });
    return new Response("not found", { status: 404 });
  };
  return { privateKey, fetchFn };
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function token(key: KeyObject, claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "k1" }) {
  const body = `${b64(header)}.${b64({ iss: ISSUER, exp: Math.floor(Date.now() / 1000) + 600, sub: "u1", ...claims })}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
}

describe("OIDC token check", () => {
  const { privateKey, fetchFn } = provider();
  const verify = createVerifier({ issuer: ISSUER, clientId: CLIENT, fetchFn });

  it("accepts a token for this app from the configured provider, however the provider names the app", async () => {
    await expect(verify(token(privateKey, { aud: CLIENT }))).resolves.toMatchObject({ sub: "u1" }); // ID tokens, Auth0, Entra
    await expect(verify(token(privateKey, { client_id: CLIENT }))).resolves.toBeTruthy(); // Cognito access tokens
    await expect(verify(token(privateKey, { aud: "account", azp: CLIENT }))).resolves.toBeTruthy(); // Keycloak, Clerk
  });

  it("refuses tokens for another app, from another issuer, expired, unsigned or forged", async () => {
    await expect(verify(token(privateKey, { aud: "other-app" }))).rejects.toThrow("another app");
    await expect(verify(token(privateKey, { aud: CLIENT, iss: "https://evil.example" }))).rejects.toThrow("another provider");
    await expect(verify(token(privateKey, { aud: CLIENT, exp: Math.floor(Date.now() / 1000) - 3600 }))).rejects.toThrow("expired");
    await expect(verify(token(privateKey, { aud: CLIENT }, { alg: "none", kid: "k1" }))).rejects.toThrow("algorithm");
    const { privateKey: stranger } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await expect(verify(token(stranger, { aud: CLIENT }))).rejects.toThrow("signature");
    const good = token(privateKey, { aud: CLIENT }).split(".");
    const tampered = [good[0], b64({ iss: ISSUER, exp: 9999999999, sub: "admin", aud: CLIENT }), good[2]].join(".");
    await expect(verify(tampered)).rejects.toThrow("signature");
    await expect(verify("")).rejects.toThrow("Sign in");
  });

  it("finds the admin claim wherever the provider puts it", () => {
    expect(claimHas({ "cognito:groups": ["admins"] }, "cognito:groups", "admins")).toBe(true);
    expect(claimHas({ realm_access: { roles: ["user", "admins"] } }, "realm_access.roles", "admins")).toBe(true);
    expect(claimHas({ roles: "editor admins" }, "roles", "admins")).toBe(true);
    expect(claimHas({ groups: ["admins-old"] }, "groups", "admins")).toBe(false);
    expect(claimHas({}, "groups", "admins")).toBe(false);
  });
});

describe("Add Data API", () => {
  const { privateKey, fetchFn } = provider();
  const settings = { issuer: ISSUER, clientId: CLIENT, adminClaim: "groups", adminValue: "admins", region: "us-east-1", workBucket: "work" };
  function setup(extra: Record<string, unknown> = {}) {
    const written: Record<string, unknown> = {};
    const tasks: string[] = [];
    const aws = {
      getJson: async (key: string) => written[key] ?? null,
      putJson: async (key: string, doc: unknown) => void (written[key] = doc),
      uploadUrl: (key: string) => `https://work.s3.amazonaws.com/${key}?X-Amz-Signature=x`,
      runTask: async (id: string) => void tasks.push(id),
    };
    const handler = createHandler({ settings: { ...settings, ...extra }, verify: createVerifier({ issuer: ISSUER, clientId: CLIENT, fetchFn }), aws });
    return { handler, written, tasks };
  }
  const call = async (
    handler: (e: unknown) => Promise<{ statusCode: number; body: string }>,
    method: string,
    path: string,
    claims?: Record<string, unknown>,
    body?: unknown,
  ) => {
    const res = await handler({
      rawPath: path,
      requestContext: { http: { method } },
      headers: claims ? { authorization: `Bearer ${token(privateKey, { aud: CLIENT, ...claims })}` } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
  const admin = { groups: ["admins"], name: "Ada Admin", email: "c@example.org" };

  it("needs a signed-in admin for everything but /api/session", async () => {
    const { handler } = setup();
    expect((await call(handler, "POST", "/api/jobs", undefined, {})).status).toBe(401);
    expect((await call(handler, "POST", "/api/jobs", { groups: ["viewers"] }, {})).status).toBe(403);
    expect(await call(handler, "GET", "/api/session", { groups: ["viewers"], name: "Viewer" })).toEqual({
      status: 200,
      body: { user: { sub: "u1", name: "Viewer", email: "", picture: "" }, admin: false },
    });
  });

  it("treats the stack's AdminEmail as an admin under any provider, but only once the provider has verified it", async () => {
    expect(isFirstAdmin({ email: "Ada@Example.org ", email_verified: true }, "ada@example.org")).toBe(true);
    expect(isFirstAdmin({ email: "ada@example.org", email_verified: "true" }, "ada@example.org")).toBe(true);
    expect(isFirstAdmin({ email: "ada@example.org" }, "ada@example.org")).toBe(false);
    expect(isFirstAdmin({ email: "ada@example.org", email_verified: false }, "ada@example.org")).toBe(false);
    expect(isFirstAdmin({ email: "someone@example.org", email_verified: true }, "ada@example.org")).toBe(false);
    expect(isFirstAdmin({ email: "", email_verified: true }, "")).toBe(false);
    const { handler } = setup({ adminEmail: "boss@example.org" });
    expect((await call(handler, "GET", "/api/session", { groups: [], email: "boss@example.org", email_verified: true })).body).toMatchObject({ admin: true });
    expect((await call(handler, "GET", "/api/session", { groups: [], email: "boss@example.org" })).body).toMatchObject({ admin: false });
  });

  it("hands out upload URLs under a fresh upload id, and refuses unusable file names", async () => {
    const { handler } = setup();
    const ok = await call(handler, "POST", "/api/uploads", admin, { files: [{ name: "parks.zip", size: 1000 }] });
    expect(ok.status).toBe(200);
    expect(ok.body.files[0].url).toMatch(new RegExp(`^https://work\\.s3\\.amazonaws\\.com/uploads/${ok.body.uploadId}/parks\\.zip\\?`));
    for (const name of ["../x", "a/b.shp", "..", ""]) {
      expect((await call(handler, "POST", "/api/uploads", admin, { files: [{ name, size: 1 }] })).status, name).toBe(400);
    }
    expect((await call(handler, "POST", "/api/uploads", admin, { files: [{ name: "big.tif", size: 6 * 1024 ** 3 }] })).status).toBe(400);
  });

  it("starts a job with the signed-in person as publisher, whatever the browser says", async () => {
    const { handler, written, tasks } = setup();
    const res = await call(handler, "POST", "/api/jobs", admin, {
      kind: "publish",
      source: { type: "url", url: "https://example.org/parks.zip" },
      target: { collection: "parks" },
      details: { title: "Parks", license: "CC-BY-4.0", publisher: { name: "Someone else" } },
    });
    expect(res.status).toBe(200);
    const job = written[`jobs/${res.body.id}/job.json`] as { details: { publisher: unknown }; requestedBy: string };
    expect(job.details.publisher).toEqual({ name: "Ada Admin", email: "c@example.org" });
    expect(job.requestedBy).toBe("u1");
    expect(tasks).toEqual([res.body.id]);
    expect((await call(handler, "GET", `/api/jobs/${res.body.id}`, admin)).body.state).toBe("queued");
    expect((await call(handler, "GET", "/api/jobs/..%2Fx", admin)).status).toBe(400);
  });

  it("says plainly when sign-in is off", async () => {
    const handler = createHandler({ settings: { ...settings, issuer: "" }, aws: {} });
    expect((await call(handler, "GET", "/api/session", admin)).status).toBe(503);
  });
});
