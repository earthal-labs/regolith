import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
// Plain JavaScript, shipped to Lambda as is. Its inferred types are loose, so the tests call it through these.
import * as apiModule from "../lambda/api/index.mjs";
import * as oidcModule from "../lambda/api/oidc.mjs";
import * as portalModule from "../lambda/api/portal.mjs";
import * as listingModule from "../lambda/api/listing.mjs";
import { fakeDynamo } from "./fake-dynamo.ts";

type Handler = (event: unknown) => Promise<{ statusCode: number; body: string }>;
type Verify = (token: string) => Promise<Record<string, unknown>>;
const createHandler = apiModule.createHandler as unknown as (options: Record<string, unknown>) => Handler;
const createVerifier = oidcModule.createVerifier as unknown as (options: { issuer: string; clientId: string; fetchFn: unknown }) => Verify;
const claimHas = oidcModule.claimHas as unknown as (claims: Record<string, unknown>, path: string, value: string) => boolean;

const COOKIE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const ISSUER = "https://id.example.org/realms/regolith";

// What CloudFormation's query API answers (XML), trimmed to the fields the receipt reads.
const STACK_XML = `<DescribeStacksResponse><DescribeStacksResult><Stacks><member>
  <StackName>Regolith</StackName><StackStatus>UPDATE_COMPLETE</StackStatus><Description>Regolith v1 &amp; friends</Description>
  <CreationTime>2026-12-01T00:00:00Z</CreationTime><LastUpdatedTime>2026-12-10T00:00:00Z</LastUpdatedTime>
  <Parameters><member><ParameterKey>SignIn</ParameterKey><ParameterValue>Cognito</ParameterValue></member></Parameters>
  <Outputs><member><OutputKey>ViewerUrl</OutputKey><OutputValue>https://d1.cloudfront.net/</OutputValue><Description>The map</Description></member></Outputs>
</member></Stacks></DescribeStacksResult></DescribeStacksResponse>`;
const RESOURCES_XML = `<ListStackResourcesResponse><ListStackResourcesResult><StackResourceSummaries>
  <member><LogicalResourceId>CatalogBucket5819BC2E</LogicalResourceId><PhysicalResourceId>regolith-catalogbucket-abc</PhysicalResourceId>
    <ResourceType>AWS::S3::Bucket</ResourceType><ResourceStatus>CREATE_COMPLETE</ResourceStatus><LastUpdatedTimestamp>2026-12-01T00:00:00Z</LastUpdatedTimestamp>
    <DriftInformation><StackResourceDriftStatus>NOT_CHECKED</StackResourceDriftStatus></DriftInformation></member>
  <member><LogicalResourceId>Mystery</LogicalResourceId><PhysicalResourceId>m-1</PhysicalResourceId><ResourceType>AWS::SNS::Topic</ResourceType>
    <ResourceStatus>CREATE_COMPLETE</ResourceStatus></member>
</StackResourceSummaries></ListStackResourcesResult></ListStackResourcesResponse>`;
const CLIENT = "regolith-viewer";

/** What the provider's UserInfo answers, by the access token's sub. */
const userinfo = new Map<string, Record<string, unknown>>();

function provider() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
  const fetchFn = async (url: string, init?: { headers?: Record<string, string> }) => {
    if (url === `${ISSUER}/.well-known/openid-configuration`)
      return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/certs`, userinfo_endpoint: `${ISSUER}/userinfo` });
    if (url === `${ISSUER}/certs`) return Response.json({ keys: [jwk] });
    if (url === `${ISSUER}/userinfo`) {
      const sub = JSON.parse(Buffer.from(init!.headers!.authorization!.split(".")[1]!, "base64url").toString()).sub;
      return userinfo.has(sub) ? Response.json(userinfo.get(sub)) : new Response("", { status: 401 });
    }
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

  it("never uses a key for an algorithm it was not published for", async () => {
    await expect(verify(token(privateKey, { aud: CLIENT }, { alg: "ES256", kid: "k1" }))).rejects.toThrow("key doesn't match");
    await expect(verify(token(privateKey, { aud: CLIENT }, { alg: "RS384", kid: "k1" }))).rejects.toThrow("key doesn't match");
  });

  it("fetches the keys again for an unknown key id at most once every few minutes", async () => {
    let fetches = 0;
    const counting = async (url: string, init?: { headers?: Record<string, string> }) => (url.endsWith("/certs") && fetches++, fetchFn(url, init));
    const v = createVerifier({ issuer: ISSUER, clientId: CLIENT, fetchFn: counting });
    await v(token(privateKey, { aud: CLIENT }));
    for (let i = 0; i < 5; i++)
      await expect(v(token(privateKey, { aud: CLIENT }, { alg: "RS256", kid: `made-up-${i}` }))).rejects.toThrow("configured provider");
    expect(fetches).toBe(1);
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
  const ADMIN = "boss@example.org";
  const settings = { issuer: ISSUER, clientId: CLIENT, adminEmail: ADMIN, region: "us-east-1", workBucket: "work", portalTable: "portal" };
  function setup(extra: Record<string, unknown> = {}, awsOverrides: Record<string, unknown> = {}) {
    const written: Record<string, unknown> = {};
    const tasks: string[] = [];
    const invited: string[] = [];
    const deleted: string[] = [];
    const cfCalls: Record<string, string>[] = [];
    const invalidated: string[][] = [];
    const catalog: Record<string, Record<string, unknown>> = {
      "catalog/catalog.json": { type: "Catalog", id: "root", links: [{ rel: "child", href: "./parks/collection.json", title: "Parks" }] },
      "catalog/parks/collection.json": { type: "Collection", id: "parks", title: "Parks", description: "Old", license: "CC0-1.0", extent: {}, links: [] },
    };
    const db = fakeDynamo();
    const aws = {
      dynamo: db.call,
      getJson: async (key: string) => written[key] ?? null,
      putJson: async (key: string, doc: unknown) => void (written[key] = doc),
      deleteJson: async (key: string) => void delete written[key],
      uploadUrl: (key: string) => `https://work.s3.amazonaws.com/${key}?X-Amz-Signature=x`,
      getCatalogJson: async (key: string) => (catalog[key] ? structuredClone(catalog[key]) : null),
      putCatalogJson: async (key: string, doc: Record<string, unknown>) => void (catalog[key] = doc),
      invalidate: async (paths: string[]) => void invalidated.push(paths),
      runTask: async (id: string) => void tasks.push(id),
      listWork: async (prefix: string) =>
        Object.keys(written)
          .filter((key) => key.startsWith(prefix))
          .map((key) => ({ key })),
      getParameter: async () => COOKIE_KEY,
      inviteToUserPool: async (email: string) => void invited.push(email),
      deleteFromUserPool: async (sub: string) => void deleted.push(sub),
      cloudformation: async (params: Record<string, string>) => {
        cfCalls.push(params);
        return params.Action === "DescribeStacks" ? STACK_XML : RESOURCES_XML;
      },
      ...awsOverrides,
    };
    const handler = createHandler({ settings: { ...settings, ...extra }, verify: createVerifier({ issuer: ISSUER, clientId: CLIENT, fetchFn }), aws });
    return { handler, written, tasks, invited, deleted, db, cfCalls, catalog, invalidated };
  }
  const call = async (
    handler: (e: unknown) => Promise<{ statusCode: number; body: string }>,
    method: string,
    path: string,
    claims?: Record<string, unknown>,
    body?: unknown,
  ) => {
    const [rawPath, rawQueryString = ""] = path.split("?");
    const res = await handler({
      rawPath,
      rawQueryString,
      requestContext: { http: { method } },
      headers: claims ? { authorization: `Bearer ${token(privateKey, { aud: CLIENT, ...claims })}` } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
  };
  const admin = { sub: "admin-sub", name: "Ada Admin", email: ADMIN, email_verified: true };
  const stranger = { sub: "stranger", name: "Stranger", email: "someone@example.org", email_verified: true };

  it("lets CloudFront share signed-out reads for a minute, and never anything sent with a token", async () => {
    const { handler } = setup();
    const raw = (method: string, rawPath: string, headers: Record<string, string> = {}) =>
      handler({ rawPath, rawQueryString: "", requestContext: { http: { method } }, headers }) as unknown as Promise<{
        statusCode: number;
        headers: Record<string, string>;
      }>;
    const shared = "public, max-age=0, s-maxage=60";
    // The home page's featured list and public web maps: the same for every visitor.
    expect((await raw("GET", "/api/portal/featured")).headers["cache-control"]).toBe(shared);
    expect((await raw("GET", "/api/maps")).headers["cache-control"]).toBe(shared);
    // "Sign in first" is the same for everyone too, so a flood of signed-out requests stays at the edge.
    const groups = await raw("GET", "/api/portal/groups");
    expect(groups.statusCode).toBe(401);
    expect(groups.headers["cache-control"]).toBe(shared);
    // Anything with a token, even a bad one, and every write stays no-store.
    const bearer = { authorization: `Bearer ${token(privateKey, { aud: CLIENT, ...admin })}` };
    expect((await raw("GET", "/api/portal/featured", bearer)).headers["cache-control"]).toBe("no-store");
    expect((await raw("GET", "/api/maps", { authorization: "Bearer nope" })).headers["cache-control"]).toBe("no-store");
    expect((await raw("GET", "/api/maps", { Authorization: "Basic eA==" })).headers["cache-control"]).toBe("no-store");
    expect((await raw("POST", "/api/maps")).headers["cache-control"]).toBe("no-store");
  });

  it("makes the stack's AdminEmail the first administrator, only once the provider has verified it", async () => {
    const { handler } = setup();
    expect((await call(handler, "GET", "/api/session", { ...admin, email_verified: false })).body).toMatchObject({ member: false, admin: false });
    expect((await call(handler, "GET", "/api/session", { ...admin, email: "BOSS@example.org" })).body).toMatchObject({ member: true, admin: true });
    const me = await call(handler, "GET", "/api/portal/me", admin);
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ id: "admin-sub", role: "administrator", status: "active" });
  });

  it("keeps each member's last sign-in from the token's auth_time", async () => {
    const { handler } = setup();
    await call(handler, "GET", "/api/portal/me", { ...admin, auth_time: 1765375200 });
    const users = await call(handler, "GET", "/api/portal/users", { ...admin, auth_time: 1765375200 });
    expect(users.body.find((u: { id: string }) => u.id === "admin-sub")).toMatchObject({ lastSeen: "2025-12-10T14:00:00.000Z" });
    // A Cognito access token carries auth_time too, and UserInfo doesn't take it away.
    const access = { sub: "admin-sub", client_id: CLIENT, aud: undefined, token_use: "access", username: "admin-sub", auth_time: 1765461600 };
    const again = await call(handler, "GET", "/api/portal/users", access);
    expect(again.body.find((u: { id: string }) => u.id === "admin-sub")).toMatchObject({ lastSeen: "2025-12-11T14:00:00.000Z" });
  });

  it("lets a member delete their own account, and their Cognito sign-in with it", async () => {
    const { handler, deleted } = setup({ userPoolId: "us-east-1_pool" });
    await call(handler, "GET", "/api/portal/me", admin);
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: viewer.email, role: "viewer" });
    expect((await call(handler, "GET", "/api/portal/me", viewer)).status).toBe(200);
    // The last administrator can't leave; nothing is deleted from the pool.
    expect((await call(handler, "DELETE", "/api/portal/me", admin)).status).toBe(409);
    expect(deleted).toEqual([]);
    expect((await call(handler, "DELETE", "/api/portal/me", viewer)).status).toBe(204);
    expect(deleted).toEqual(["viewer-sub"]);
    expect((await call(handler, "GET", "/api/portal/me", viewer)).status).toBe(401);
  });

  it("deletes a removed member's Cognito sign-in, and an untaken invitation's by its email", async () => {
    const { handler, deleted } = setup({ userPoolId: "us-east-1_pool" });
    await call(handler, "GET", "/api/portal/me", admin);
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: viewer.email, role: "viewer" });
    await call(handler, "GET", "/api/portal/me", viewer);
    const pending = await call(handler, "POST", "/api/portal/users", admin, { email: "later@example.org", role: "viewer" });
    // A viewer can't remove anyone, and nothing leaves the pool.
    expect((await call(handler, "DELETE", "/api/portal/users/admin-sub", viewer)).status).toBe(403);
    expect(deleted).toEqual([]);
    expect((await call(handler, "DELETE", "/api/portal/users/viewer-sub", admin)).status).toBe(204);
    expect((await call(handler, "DELETE", `/api/portal/users/${pending.body.id}`, admin)).status).toBe(204);
    expect(deleted).toEqual(["viewer-sub", "later@example.org"]);
    expect((await call(handler, "GET", "/api/portal/me", viewer)).status).toBe(401);
  });

  it("leaves another provider's accounts alone when a member is removed", async () => {
    const { handler, deleted } = setup();
    await call(handler, "GET", "/api/portal/me", admin);
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: viewer.email, role: "viewer" });
    await call(handler, "GET", "/api/portal/me", viewer);
    expect((await call(handler, "DELETE", "/api/portal/users/viewer-sub", admin)).status).toBe(204);
    expect(deleted).toEqual([]);
  });

  it("finds the first administrator's email in UserInfo when the access token has none (Cognito access tokens never do)", async () => {
    const { handler } = setup();
    // A Cognito access token: client_id instead of aud, no email, no name.
    const access = { sub: "cognito-sub", client_id: CLIENT, aud: undefined, token_use: "access", username: "cognito-sub" };
    userinfo.set("cognito-sub", { sub: "cognito-sub", email: ADMIN, email_verified: "true", name: "Ada Admin" });
    expect((await call(handler, "GET", "/api/session", access)).body).toMatchObject({ member: true, admin: true, user: { name: "Ada Admin", email: ADMIN } });
    // From then on the member is found by sub alone.
    userinfo.delete("cognito-sub");
    expect((await call(handler, "GET", "/api/portal/me", access)).body).toMatchObject({ id: "cognito-sub", role: "administrator" });
  });

  it("ignores UserInfo that is unverified or about someone else", async () => {
    const { handler } = setup();
    const access = { sub: "other-sub", client_id: CLIENT, aud: undefined };
    userinfo.set("other-sub", { sub: "other-sub", email: ADMIN, email_verified: "false" });
    expect((await call(handler, "GET", "/api/session", access)).body).toMatchObject({ member: false, admin: false });
    userinfo.set("other-sub", { sub: "admin-sub", email: ADMIN, email_verified: true });
    expect((await call(handler, "GET", "/api/session", access)).body).toMatchObject({ member: false, admin: false });
  });

  it("refuses everyone who isn't a member, however valid their token", async () => {
    const { handler } = setup();
    await call(handler, "GET", "/api/session", admin);
    expect((await call(handler, "POST", "/api/jobs", undefined, {})).status).toBe(401);
    expect((await call(handler, "POST", "/api/jobs", stranger, {})).status).toBe(401);
    expect((await call(handler, "GET", "/api/portal/me", stranger)).status).toBe(401);
    expect((await call(handler, "GET", "/api/portal/groups", stranger)).status).toBe(401);
    expect(await call(handler, "GET", "/api/session", stranger)).toEqual({
      status: 200,
      body: { user: { sub: "stranger", name: "Stranger", email: "someone@example.org", picture: "" }, member: false, admin: false },
    });
  });

  it("invites by email: Cognito gets the sign-in, the verified email claims the invitation, and the role decides Add Data", async () => {
    const { handler, invited } = setup({ userPoolId: "us-east-1_pool" });
    const inv = await call(handler, "POST", "/api/portal/users", admin, { email: "viewer@example.org", name: "Vi", role: "viewer" });
    expect(inv).toMatchObject({ status: 200, body: { status: "invited", role: "viewer" } });
    expect(invited).toEqual(["viewer@example.org"]);
    const viewer = { sub: "viewer-sub", name: "Vi", email: "viewer@example.org", email_verified: true };
    expect((await call(handler, "GET", "/api/portal/me", { ...viewer, email_verified: false })).status).toBe(401);
    expect((await call(handler, "GET", "/api/portal/me", viewer)).body).toMatchObject({ id: "viewer-sub", status: "active", role: "viewer" });
    expect((await call(handler, "POST", "/api/jobs", viewer, {})).status).toBe(403);
    expect((await call(handler, "POST", "/api/portal/users", viewer, { email: "x@example.org", role: "administrator" })).status).toBe(403);
  });

  it("invites many at once: each row on its own, a Cognito sign-in for each, and none kept without one", async () => {
    const sent: string[] = [];
    let quota = 2;
    const { handler } = setup(
      { userPoolId: "us-east-1_pool" },
      {
        inviteToUserPool: async (email: string) => {
          if (email === "broken@x.org") throw new Error("AdminCreateUser: 500 InternalErrorException");
          if (quota-- <= 0) throw new Error("AdminCreateUser: 400 LimitExceededException");
          sent.push(email);
        },
      },
    );
    await call(handler, "GET", "/api/portal/me", admin);
    const res = await call(handler, "POST", "/api/portal/users/bulk", admin, {
      invitations: [
        { email: "a@x.org", name: "A", role: "viewer" },
        { email: ADMIN, role: "viewer" },
        { email: "nope", role: "viewer" },
        { email: "b@x.org", role: "wizard" },
        { email: "broken@x.org", role: "viewer" },
        { email: "c@x.org", role: "publisher" },
        { email: "d@x.org", role: "viewer" },
        { email: "e@x.org", role: "viewer" },
      ],
    });
    expect(res.status).toBe(200);
    const byEmail = Object.fromEntries(res.body.map((o: { email: string; ok: boolean; status?: number }) => [o.email, o.ok ? "ok" : o.status]));
    expect(byEmail).toMatchObject({ "a@x.org": "ok", [ADMIN]: 409, nope: 400, "b@x.org": 400, "broken@x.org": 502 });
    // Two sign-ins fit the quota; once it ran out, nothing more was tried.
    expect(sent).toHaveLength(2);
    expect(res.body.filter((o: { ok: boolean }) => o.ok)).toHaveLength(2);
    expect(res.body.filter((o: { message?: string }) => o.message?.includes("run out")).length).toBeGreaterThanOrEqual(1);
    const users = (await call(handler, "GET", "/api/portal/users", admin)).body as { email: string }[];
    expect(users.map((u) => u.email).sort()).toEqual([ADMIN, ...sent].sort());
  });

  it("refuses bulk invites from non-administrators and oversized lists whole", async () => {
    const { handler } = setup();
    await call(handler, "GET", "/api/portal/me", admin);
    await call(handler, "POST", "/api/portal/users", admin, { email: "viewer@example.org", role: "viewer" });
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    expect((await call(handler, "POST", "/api/portal/users/bulk", viewer, { invitations: [{ email: "z@x.org", role: "viewer" }] })).status).toBe(403);
    const big = Array.from({ length: 101 }, (_, i) => ({ email: `p${i}@x.org`, role: "viewer" }));
    expect((await call(handler, "POST", "/api/portal/users/bulk", admin, { invitations: big })).status).toBe(413);
    expect((await call(handler, "POST", "/api/portal/users/bulk", admin, {})).status).toBe(400);
    expect((await call(handler, "GET", "/api/portal/users", admin)).body).toHaveLength(2);
  });

  it("answers a group someone can't see exactly like one that doesn't exist, and never lists it", async () => {
    const { handler } = setup();
    await call(handler, "POST", "/api/portal/users", admin, { email: "viewer@example.org", role: "viewer" });
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    const group = await call(handler, "POST", "/api/portal/groups", admin, { title: "Board only", access: "private", join: "invite" });
    expect(group.status).toBe(200);
    const hidden = await call(handler, "GET", `/api/portal/groups/${group.body.id}`, viewer);
    const missing = await call(handler, "GET", "/api/portal/groups/no-such-group", viewer);
    expect(hidden).toEqual(missing);
    expect(hidden.status).toBe(404);
    expect(JSON.stringify((await call(handler, "GET", "/api/portal/groups", viewer)).body)).not.toContain("Board only");
    expect((await call(handler, "GET", "/api/portal/groups?member=true", admin)).body.map((g: { title: string }) => g.title)).toEqual(["Board only"]);
  });

  it("keeps the home page an administrator designs, and keeps it when a later save leaves it out", async () => {
    const { handler } = setup();
    const home = { title: "City data", tagline: "Open data for the city.", align: "center" };
    expect((await call(handler, "PUT", "/api/portal/featured", admin, { items: [], groups: [], home })).status).toBe(200);
    expect((await call(handler, "PUT", "/api/portal/featured", admin, { items: [], groups: [] })).status).toBe(200);
    expect((await call(handler, "GET", "/api/portal/featured", admin)).body).toMatchObject({ home });
    // Visitors who aren't signed in see the same home page.
    const visitor = await call(handler, "GET", "/api/portal/featured");
    expect(visitor.status).toBe(200);
    expect(visitor.body).toMatchObject({ home });
    // Everything else in the portal still needs a sign-in.
    expect((await call(handler, "GET", "/api/portal/groups")).status).toBe(401);
  });

  it("keeps the site's brand, with an inline logo and tab icon, and shows it to visitors", async () => {
    const { handler } = setup();
    const icon = "data:image/png;base64," + "A".repeat(39_000);
    const site = { name: "County Open Data", accent: "#0f6f74", logo: icon, favicon: icon };
    expect((await call(handler, "PUT", "/api/portal/featured", admin, { items: [], groups: [], site })).status).toBe(200);
    expect((await call(handler, "PUT", "/api/portal/featured", admin, { items: [], groups: [], home: { title: "Hi" } })).status).toBe(200);
    expect((await call(handler, "GET", "/api/portal/featured")).body).toMatchObject({ site, home: { title: "Hi" } });
    // Unsafe pictures are dropped, not stored.
    await call(handler, "PUT", "/api/portal/featured", admin, { items: [], groups: [], site: { name: "X", logo: "javascript:alert(1)" } });
    expect((await call(handler, "GET", "/api/portal/featured")).body.site).toEqual({ name: "X" });
  });

  it("keeps the organization's banner, shows it to visitors while it is on, and keeps a draft for administrators", async () => {
    const { handler } = setup();
    const banner = { enabled: true, message: "Maintenance tonight", tone: "warning", link: { label: "Details", href: "/status" } };
    expect((await call(handler, "PUT", "/api/portal/featured", admin, { items: [], groups: [], banner })).status).toBe(200);
    expect((await call(handler, "GET", "/api/portal/featured")).body.banner).toMatchObject(banner);
    await call(handler, "PUT", "/api/portal/featured", admin, { items: [], groups: [], banner: { ...banner, enabled: false } });
    expect((await call(handler, "GET", "/api/portal/featured")).body.banner).toBeUndefined();
    expect((await call(handler, "GET", "/api/portal/featured", admin)).body.banner).toMatchObject({ enabled: false, message: "Maintenance tonight" });
  });

  it("writes a dataset's details into its collection for an administrator, and refuses everyone else", async () => {
    const { handler, catalog, invalidated } = setup();
    const details = {
      title: "City parks",
      summary: "Every park.",
      description: "## Parks\n\n| a | b |\n| --- | --- |",
      keywords: ["parks", "parks"],
      license: "ODbL-1.0",
    };
    const res = await call(handler, "PATCH", "/api/portal/items/parks/details", admin, details);
    expect(res.status).toBe(204);
    expect(catalog["catalog/parks/collection.json"]).toMatchObject({
      id: "parks",
      title: "City parks",
      "regolith:summary": "Every park.",
      description: details.description,
      keywords: ["parks"],
      license: "ODbL-1.0",
      extent: {},
    });
    expect((catalog["catalog/catalog.json"].links as { title: string }[])[0]!.title).toBe("City parks");
    expect(invalidated).toEqual([["/catalog/parks/collection.json", "/catalog/catalog.json"]]);
    // Signed out, or a member without the right: no change.
    expect((await call(handler, "PATCH", "/api/portal/items/parks/details", undefined, { title: "x" })).status).toBe(401);
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: viewer.email, role: "viewer" });
    expect((await call(handler, "PATCH", "/api/portal/items/parks/details", viewer, { title: "x" })).status).toBe(403);
    expect(catalog["catalog/parks/collection.json"]!.title).toBe("City parks");
    // A dataset that isn't there, and an empty change.
    expect((await call(handler, "PATCH", "/api/portal/items/nope/details", admin, { title: "x" })).status).toBe(404);
    expect((await call(handler, "PATCH", "/api/portal/items/parks/details", admin, { title: " " })).status).toBe(400);
  });

  it("edits and deletes a map the catalog publishes, writing the root catalog's list of maps", async () => {
    const { handler, catalog, invalidated, tasks } = setup();
    // An older catalog: its map comes from regolith:viewer, as id catalog-map.
    catalog["catalog/catalog.json"]!.title = "Parks catalog";
    catalog["catalog/catalog.json"]!["regolith:viewer"] = { visible: ["parks"] };
    await call(handler, "GET", "/api/portal/me", admin);
    const edit = await call(handler, "PATCH", "/api/portal/items/catalog-map/details", admin, {
      title: "Park map",
      summary: "Every park.",
      keywords: ["parks"],
    });
    expect(edit.status).toBe(204);
    const maps = catalog["catalog/catalog.json"]!["regolith:webmaps"] as Record<string, unknown>[];
    expect(maps).toHaveLength(1);
    expect(maps[0]).toMatchObject({ id: "catalog-map", title: "Park map", summary: "Every park.", tags: ["parks"], layers: [{ collection: "parks" }] });
    // The viewer settings stay; only the list of maps is new.
    expect(catalog["catalog/catalog.json"]!["regolith:viewer"]).toEqual({ visible: ["parks"] });
    expect(invalidated.at(-1)).toEqual(["/catalog/catalog.json"]);
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: viewer.email, role: "viewer" });
    expect((await call(handler, "PATCH", "/api/portal/items/catalog-map/details", viewer, { title: "x" })).status).toBe(403);
    expect((await call(handler, "DELETE", "/api/portal/items/catalog-map", viewer)).status).toBe(403);
    // Delete takes it out of the list at once (no worker job) and leaves its layers alone.
    expect((await call(handler, "DELETE", "/api/portal/items/catalog-map", admin)).status).toBe(204);
    expect(catalog["catalog/catalog.json"]!["regolith:webmaps"]).toEqual([]);
    expect(catalog["catalog/parks/collection.json"]).toBeTruthy();
    expect(tasks).toEqual([]);
    expect((await call(handler, "DELETE", "/api/portal/items/catalog-map", admin)).status).toBe(404);
    const activity = await call(handler, "GET", "/api/portal/activity", admin);
    expect(activity.body[0]).toMatchObject({ action: "item.delete", target: { id: "catalog-map", name: "Park map" } });
    // The log from a time: nothing yet tomorrow.
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    expect((await call(handler, "GET", `/api/portal/activity?since=${encodeURIComponent(tomorrow)}`, admin)).body).toEqual([]);
  });

  it("keeps organization settings, custom roles and an activity log for administrators", async () => {
    const { handler } = setup();
    await call(handler, "GET", "/api/portal/me", admin);
    expect((await call(handler, "PUT", "/api/portal/settings", admin, { defaultRole: "contributor", defaultLicense: "CC-BY-4.0" })).body).toMatchObject({
      defaultRole: "contributor",
    });
    expect((await call(handler, "GET", "/api/portal/settings", admin)).body).toMatchObject({ defaultLicense: "CC-BY-4.0" });
    const role = await call(handler, "POST", "/api/portal/roles", admin, { title: "Data steward", privileges: ["groups:join", "content:edit-any"] });
    expect(role.status).toBe(200);
    expect(role.body).toMatchObject({ id: "data-steward" });
    expect((await call(handler, "PUT", "/api/portal/roles/administrator", admin, { title: "Boss", privileges: [] })).status).toBe(409);
    expect((await call(handler, "DELETE", "/api/portal/roles/data-steward", admin)).status).toBe(204);
    const activity = await call(handler, "GET", "/api/portal/activity", admin);
    expect(activity.body.map((a: { action: string }) => a.action)).toEqual(["role.delete", "role.save", "settings.change"]);
    // Members who aren't administrators see none of it.
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: viewer.email, role: "viewer" });
    expect((await call(handler, "GET", "/api/portal/settings", viewer)).status).toBe(403);
    expect((await call(handler, "GET", "/api/portal/activity", viewer)).status).toBe(403);
    expect((await call(handler, "GET", "/api/portal/usage", viewer)).status).toBe(403);
    expect((await call(handler, "GET", "/api/portal/health", viewer)).status).toBe(403);
  });

  it("makes access tokens that act as their member until revoked, and never manage tokens themselves", async () => {
    const { handler, db } = setup();
    const member = { sub: "member-sub", name: "Mo Member", email: "member@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: member.email, role: "viewer" });
    await call(handler, "GET", "/api/portal/me", member);
    const withToken = (method: string, path: string, secret: string, body?: unknown) =>
      handler({
        rawPath: path,
        rawQueryString: "",
        requestContext: { http: { method } },
        headers: { authorization: `Bearer ${secret}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      }) as unknown as Promise<{ statusCode: number; body: string }>;

    expect((await call(handler, "POST", "/api/portal/me/tokens", member, { name: "", days: 30 })).status).toBe(400);
    expect((await call(handler, "POST", "/api/portal/me/tokens", member, { name: "Sync", days: 400 })).status).toBe(400);
    const made = await call(handler, "POST", "/api/portal/me/tokens", member, { name: "Nightly sync", days: 30 });
    expect(made.status).toBe(200);
    expect(made.body.token).toMatch(/^rgl_pat_[A-Za-z0-9_-]{43}$/);
    // Only a hash of the secret is kept.
    expect(JSON.stringify([...db.others.entries()])).not.toContain(made.body.token);
    const listed = await call(handler, "GET", "/api/portal/me/tokens", member);
    expect(listed.body).toEqual([{ id: made.body.id, name: "Nightly sync", created: made.body.created, expires: made.body.expires }]);
    expect(Date.parse(made.body.expires) - Date.parse(made.body.created)).toBe(30 * 86_400_000);

    // The token is the member: their portal, and nothing more.
    const me = await withToken("GET", "/api/portal/me", made.body.token);
    expect(me.statusCode).toBe(200);
    expect(JSON.parse(me.body)).toMatchObject({ email: member.email, role: "viewer" });
    expect((await withToken("GET", "/api/portal/activity", made.body.token)).statusCode).toBe(403);
    // It can't make, revoke or delete anything of the account's.
    expect((await withToken("POST", "/api/portal/me/tokens", made.body.token, { name: "Child", days: 1 })).statusCode).toBe(403);
    expect((await withToken("DELETE", `/api/portal/me/tokens/${made.body.id}`, made.body.token)).statusCode).toBe(403);
    expect((await withToken("DELETE", "/api/portal/me", made.body.token)).statusCode).toBe(403);
    // Someone else can't see or revoke it.
    expect((await call(handler, "GET", "/api/portal/me/tokens", admin)).body).toEqual([]);
    expect((await call(handler, "DELETE", `/api/portal/me/tokens/${made.body.id}`, admin)).status).toBe(404);
    // A made-up token is refused.
    expect((await withToken("GET", "/api/portal/me", "rgl_pat_nope")).statusCode).toBe(401);

    // Revoked: it stops at once, and both steps are in the log.
    expect((await call(handler, "DELETE", `/api/portal/me/tokens/${made.body.id}`, member)).status).toBe(204);
    expect((await withToken("GET", "/api/portal/me", made.body.token)).statusCode).toBe(401);
    expect((await call(handler, "GET", "/api/portal/me/tokens", member)).body).toEqual([]);
    const log = (await call(handler, "GET", "/api/portal/activity", admin)).body as { action: string; target?: { name?: string } }[];
    expect(log.slice(0, 2).map((a) => [a.action, a.target?.name])).toEqual([
      ["token.revoke", "Nightly sync"],
      ["token.create", "Nightly sync"],
    ]);

    // A member who leaves takes their tokens' access with them.
    const again = await call(handler, "POST", "/api/portal/me/tokens", member, { name: "Again", days: 1 });
    const users = (await call(handler, "GET", "/api/portal/users", admin)).body as { id: string; email: string }[];
    expect((await call(handler, "DELETE", `/api/portal/users/${users.find((u) => u.email === member.email)!.id}`, admin)).status).toBe(204);
    expect((await withToken("GET", "/api/portal/me", again.body.token)).statusCode).not.toBe(200);
  });

  it("deletes a member's access tokens when they are removed or leave, and never lets a token join by email", async () => {
    const member = { sub: "member-sub", name: "Mo Member", email: "member@example.org", email_verified: true };
    const tokenRows = (db: ReturnType<typeof fakeDynamo>) => [...db.others.keys()].filter((k) => k.startsWith("token"));
    const meWith = (handler: ReturnType<typeof setup>["handler"], secret: string) =>
      handler({ rawPath: "/api/portal/me", rawQueryString: "", requestContext: { http: { method: "GET" } }, headers: { authorization: `Bearer ${secret}` } });
    const join = async (handler: ReturnType<typeof setup>["handler"]) => {
      await call(handler, "POST", "/api/portal/users", admin, { email: member.email, role: "viewer" });
      await call(handler, "GET", "/api/portal/me", member);
      return (await call(handler, "POST", "/api/portal/me/tokens", member, { name: "Sync", days: 365 })).body.token as string;
    };
    const memberId = async (handler: ReturnType<typeof setup>["handler"]) =>
      ((await call(handler, "GET", "/api/portal/users", admin)).body as { id: string; email: string }[]).find((u) => u.email === member.email)?.id;

    // Removed by an administrator: nothing of the token stays in the table.
    const removed = setup();
    const first = await join(removed.handler);
    expect(tokenRows(removed.db)).toHaveLength(2);
    expect((await call(removed.handler, "DELETE", `/api/portal/users/${await memberId(removed.handler)}`, admin)).status).toBe(204);
    expect(tokenRows(removed.db)).toEqual([]);
    expect((await meWith(removed.handler, first)).statusCode).toBe(401);

    // Leaving by deleting the account does the same.
    const left = setup();
    const second = await join(left.handler);
    expect((await call(left.handler, "DELETE", "/api/portal/me", member)).status).toBe(204);
    expect(tokenRows(left.db)).toEqual([]);
    expect((await meWith(left.handler, second)).statusCode).toBe(401);

    // Even a token that outlived its member (the delete failed) gets nobody back in: not through an email domain the
    // organization lets join, and not through a new invitation to the same address.
    const stuck = fakeDynamo();
    const kept = setup(
      {},
      {
        dynamo: (target: string, body: Record<string, unknown>) =>
          target === "DeleteItem" ? Promise.resolve({ ok: false, status: 500, json: async () => ({}) }) : stuck.call(target, body),
      },
    );
    const third = await join(kept.handler);
    expect((await call(kept.handler, "PUT", "/api/portal/settings", admin, { joinDomains: ["example.org"] })).status).toBe(200);
    expect((await call(kept.handler, "DELETE", `/api/portal/users/${await memberId(kept.handler)}`, admin)).status).toBe(204);
    expect(tokenRows(stuck)).toHaveLength(2);
    expect((await meWith(kept.handler, third)).statusCode).toBe(401);
    await call(kept.handler, "POST", "/api/portal/users", admin, { email: member.email, role: "viewer" });
    expect((await meWith(kept.handler, third)).statusCode).toBe(401);
    expect(await memberId(kept.handler)).not.toBe(member.sub);
  });

  it("archives every activity entry and answers a period from the archive, past the latest 300", async () => {
    const { handler, db } = setup({ auditTable: "audit" });
    await call(handler, "GET", "/api/portal/me", admin);
    await call(handler, "PUT", "/api/portal/settings", admin, { defaultRole: "contributor" });
    await call(handler, "POST", "/api/portal/roles", admin, { title: "Data steward", privileges: ["groups:join"] });
    // Each save adds only its own entries to the archive.
    expect(db.archive.map((a) => JSON.parse(a.entry).action)).toEqual(["settings.change", "role.save"]);
    expect(db.archive[0]!.month).toBe(new Date().toISOString().slice(0, 7));
    expect(db.archive[0]!.expires).toBeUndefined();
    // An entry the portal no longer keeps (it keeps the latest 300) still comes back from the archive.
    const old = { at: new Date(Date.now() - 40 * 86_400_000).toISOString(), action: "member.invite", target: { id: "u-old", name: "Old" } };
    db.archive.push({ month: old.at.slice(0, 7), sk: `${old.at}#x`, entry: JSON.stringify(old) });
    const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const res = await call(handler, "GET", `/api/portal/activity?since=${encodeURIComponent(since)}`, admin);
    expect(res.body.map((a: { action: string }) => a.action)).toEqual(["role.save", "settings.change", "member.invite"]);
    // Without a time: the portal's own copy, as before.
    expect((await call(handler, "GET", "/api/portal/activity", admin)).body).toHaveLength(2);
    // Administrators only, archive or not.
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: viewer.email, role: "viewer" });
    expect((await call(handler, "GET", `/api/portal/activity?since=${encodeURIComponent(since)}`, viewer)).status).toBe(403);
  });

  it("starts delete and restore jobs for a dataset's owner or an administrator, with its place in the catalog", async () => {
    const { handler, written, tasks } = setup();
    const restore = await call(handler, "POST", "/api/portal/items/parks/restore", admin, { version: "1.0.0" });
    expect(restore.status).toBe(202);
    expect(written[`jobs/${restore.body.job}/job.json`]).toMatchObject({
      kind: "restore",
      target: { collection: "parks", path: "parks", parentKey: "catalog/catalog.json", version: "1.0.0" },
    });
    expect(tasks).toEqual([restore.body.job]);
    expect((await call(handler, "POST", "/api/portal/items/parks/restore", admin, { version: "../1" })).status).toBe(400);
    expect((await call(handler, "POST", "/api/portal/items/nope/restore", admin, { version: "1.0.0" })).status).toBe(404);
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: viewer.email, role: "viewer" });
    expect((await call(handler, "DELETE", "/api/portal/items/parks", viewer)).status).toBe(403);
    const del = await call(handler, "DELETE", "/api/portal/items/parks", admin);
    expect(del.status).toBe(202);
    expect(written[`jobs/${del.body.job}/job.json`]).toMatchObject({ kind: "delete", target: { path: "parks" } });
    const activity = await call(handler, "GET", "/api/portal/activity", admin);
    const items = activity.body.filter((a: { action: string }) => a.action.startsWith("item."));
    expect(items.map((a: { action: string; detail?: string }) => [a.action, a.detail])).toEqual([
      ["item.delete", undefined],
      ["item.restore", "1.0.0"],
    ]);
  });

  it("saves a named style as a Portolan style asset, the default one also as the dataset's symbology", async () => {
    const { handler, catalog, invalidated } = setup();
    const symbology = { field: "acres", ramp: "viridis" };
    const style = { version: 8, sources: { parks: { type: "geojson", data: "../parks.parquet" } }, layers: [{ id: "parks", type: "fill", source: "parks" }] };
    expect((await call(handler, "POST", "/api/portal/items/parks/styles", admin, { title: "By size", symbology, style })).status).toBe(200);
    expect(catalog["catalog/parks/styles/by-size.json"]).toMatchObject({ version: 8, name: "By size", metadata: { "regolith:symbology": symbology } });
    expect(catalog["catalog/parks/collection.json"]).toMatchObject({
      "regolith:symbology": symbology,
      assets: { "style-by-size": { href: "./styles/by-size.json", roles: ["style", "default"], title: "By size" } },
    });
    // A second default takes over; the first stays as a plain style.
    await call(handler, "POST", "/api/portal/items/parks/styles", admin, { title: "Plain", symbology: { color: "#123456" } });
    const assets = catalog["catalog/parks/collection.json"]!.assets as Record<string, { roles: string[] }>;
    expect(assets["style-by-size"]!.roles).toEqual(["style"]);
    expect(assets["style-plain"]!.roles).toEqual(["style", "default"]);
    expect(invalidated.at(-1)).toEqual(["/catalog/parks/collection.json", "/catalog/parks/styles/plain.json"]);
    expect((await call(handler, "POST", "/api/portal/items/parks/styles", admin, { title: "", symbology })).status).toBe(400);
  });

  it("saves a new thumbnail for a dataset's owner or an administrator, as its only thumbnail asset", async () => {
    const files: Record<string, { bytes: Uint8Array; type: string }> = {};
    const { handler, catalog, invalidated } = setup(
      {},
      { putCatalogFile: async (key: string, bytes: Uint8Array, type: string) => void (files[key] = { bytes, type }) },
    );
    catalog["catalog/parks/collection.json"]!.assets = {
      data: { href: "./parks.parquet", roles: ["data"] },
      thumb: { href: "./thumb.png", roles: ["thumbnail"] },
      moving: { href: "./thumb.webp", roles: ["thumbnail", "animated"] },
    };
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    const ok = await call(handler, "PUT", "/api/portal/items/parks/thumbnail", admin, { contentType: "image/png", data: png.toString("base64") });
    expect(ok.status).toBe(204);
    const [key] = Object.keys(files);
    expect(key).toMatch(/^catalog\/parks\/thumbnails\/\d{8}T\d{6}Z\.png$/);
    expect(Buffer.from(files[key!]!.bytes).equals(png)).toBe(true);
    expect(files[key!]!.type).toBe("image/png");
    const assets = catalog["catalog/parks/collection.json"]!.assets as Record<string, { href: string; roles: string[] }>;
    expect(Object.keys(assets).sort()).toEqual(["data", "thumbnail"]);
    expect(assets.thumbnail).toMatchObject({ href: `./thumbnails/${key!.split("/").at(-1)}`, roles: ["thumbnail"], type: "image/png" });
    expect(invalidated.at(-1)).toEqual(["/catalog/parks/collection.json"]);
    // A file that isn't the picture it claims, the wrong kind, too large, a web map, or someone who may not edit it.
    const put = (claims: Record<string, unknown>, body: unknown, id = "parks") => call(handler, "PUT", `/api/portal/items/${id}/thumbnail`, claims, body);
    expect((await put(admin, { contentType: "image/jpeg", data: png.toString("base64") })).status).toBe(400);
    expect((await put(admin, { contentType: "image/svg+xml", data: png.toString("base64") })).status).toBe(400);
    expect((await put(admin, { contentType: "image/png", data: "not base64!" })).status).toBe(400);
    const big = Buffer.concat([png, Buffer.alloc(1024 * 1024)]);
    expect((await put(admin, { contentType: "image/png", data: big.toString("base64") })).status).toBe(413);
    expect((await put(admin, { contentType: "image/png", data: png.toString("base64") }, "map-00000000-0000-4000-8000-000000000000")).status).toBe(400);
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: viewer.email, role: "viewer" });
    expect((await put(viewer, { contentType: "image/png", data: png.toString("base64") })).status).toBe(403);
    expect(Object.keys(files)).toHaveLength(1);
  });

  it("gives administrators a presigned upload for a basemap file, and removes files no basemap names after a day", async () => {
    const day = 24 * 3600 * 1000;
    const listed = [
      { key: "basemaps/aaaa1111-city.pmtiles", modified: Date.now() - 3 * day },
      { key: "basemaps/bbbb2222-old.pmtiles", modified: Date.now() - 3 * day },
      { key: "basemaps/cccc3333-fresh.pmtiles", modified: Date.now() - 1000 },
    ];
    const removed: string[] = [];
    const { handler } = setup(
      { basemapsPrefix: "basemaps" },
      {
        catalogUploadUrl: (key: string) => `https://catalog.s3.amazonaws.com/${key}?X-Amz-Signature=x`,
        listCatalog: async () => listed,
        deleteCatalogFile: async (key: string) => void removed.push(key),
      },
    );
    const ok = await call(handler, "POST", "/api/portal/basemaps", admin, { name: "My City.pmtiles", size: 1024 });
    expect(ok.status).toBe(200);
    expect(ok.body.url).toMatch(/^\/basemaps\/[0-9a-f]{8}-my-city\.pmtiles$/);
    expect(ok.body.upload).toBe(`https://catalog.s3.amazonaws.com${ok.body.url}?X-Amz-Signature=x`);
    expect(ok.body.headers).toEqual({ "content-type": "application/octet-stream" });
    // Wrong kind, empty, too large, or not an administrator.
    expect((await call(handler, "POST", "/api/portal/basemaps", admin, { name: "city.mbtiles", size: 10 })).status).toBe(400);
    expect((await call(handler, "POST", "/api/portal/basemaps", admin, { name: "city.pmtiles", size: 0 })).status).toBe(400);
    expect((await call(handler, "POST", "/api/portal/basemaps", admin, { name: "planet.pmtiles", size: 6 * 1024 ** 3 })).status).toBe(413);
    const viewer = { sub: "viewer-sub", email: "viewer@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: viewer.email, role: "viewer" });
    expect((await call(handler, "POST", "/api/portal/basemaps", viewer, { name: "city.pmtiles", size: 10 })).status).toBe(403);
    // Saving the site's basemaps keeps the files they name and fresh uploads; older unnamed files go.
    removed.length = 0;
    const featured = (await call(handler, "GET", "/api/portal/featured", admin)).body;
    const saved = await call(handler, "PUT", "/api/portal/featured", admin, {
      ...featured,
      map: { basemaps: [{ id: "city", title: "City", url: "/basemaps/aaaa1111-city.pmtiles" }], allowOnlineBasemaps: false },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.map).toMatchObject({ allowOnlineBasemaps: false, basemaps: [{ id: "city", url: "/basemaps/aaaa1111-city.pmtiles" }] });
    expect(removed).toEqual(["basemaps/bbbb2222-old.pmtiles"]);
  });

  it("tells anyone who owns a dataset and lets an administrator hand it to another member", async () => {
    const { handler } = setup();
    const me = (await call(handler, "GET", "/api/portal/me", admin)).body;
    const pub = { sub: "pub-sub", name: "Pat", email: "pat@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: pub.email, role: "publisher" });
    const patId = (await call(handler, "GET", "/api/portal/me", pub)).body.id;
    // No record yet (public by default): no owner to show; an administrator gives it one, and it stays public.
    expect((await call(handler, "GET", "/api/portal/items/parks/owner")).status).toBe(404);
    expect((await call(handler, "PUT", "/api/portal/items/parks/owner", pub, { userId: patId })).status).toBe(403);
    const set = await call(handler, "PUT", "/api/portal/items/parks/owner", admin, { userId: me.id });
    expect(set.body).toMatchObject({ owner: me.id, access: "public" });
    expect((await call(handler, "GET", "/api/portal/items/parks/owner")).body).toMatchObject({ id: me.id, name: "Ada Admin" });
    expect((await call(handler, "PUT", "/api/portal/items/parks/owner", admin, { userId: "nobody" })).status).toBe(400);
    expect((await call(handler, "PUT", "/api/portal/items/parks/owner", admin, { userId: patId })).status).toBe(200);
    expect((await call(handler, "GET", "/api/portal/items/parks/owner", admin)).body).toMatchObject({ id: patId, name: "Pat" });
    // Every owner at once, for cards: signed out too, only items the visitor may see.
    expect((await call(handler, "GET", "/api/portal/items/owners")).body).toEqual({ parks: { id: patId, name: "Pat" } });
  });

  it("reports usage from the catalog's version log and starts one catalog check at a time", async () => {
    const { handler, catalog, written, tasks } = setup();
    catalog["catalog/versions.json"] = { collections: { parks: { total_size_bytes: 2048 }, roads: { total_size_bytes: 1024 } } };
    const usage = await call(handler, "GET", "/api/portal/usage", admin);
    expect(usage.body).toMatchObject({ datasets: 2, storageBytes: 3072, members: 1, groups: 0, maps: 0 });
    expect((await call(handler, "GET", "/api/portal/health", admin)).body).toEqual({ checked: null, state: "idle", findings: [] });
    const started = await call(handler, "POST", "/api/portal/health", admin);
    expect(started.body.state).toBe("running");
    expect(started.body.job).toBeUndefined();
    expect(written[`jobs/${tasks[0]}/job.json`]).toMatchObject({ kind: "check" });
    await call(handler, "POST", "/api/portal/health", admin);
    expect(tasks).toHaveLength(1);
    // A check whose task failed says so.
    written[`jobs/${tasks[0]}/status.json`] = { state: "failed", error: "Portolan stopped." };
    expect((await call(handler, "GET", "/api/portal/health", admin)).body).toMatchObject({ state: "failed", error: "Portolan stopped." });
  });

  it("edits a dataset whose id holds a slash, whether the slash arrives encoded or not", async () => {
    const { handler, catalog } = setup();
    catalog["catalog/catalog.json"]!.links = [
      ...(catalog["catalog/catalog.json"]!.links as object[]),
      { rel: "child", href: "./weather/catalog.json", title: "Weather" },
    ];
    catalog["catalog/weather/catalog.json"] = { type: "Catalog", id: "weather", links: [{ rel: "child", href: "./temperature/collection.json" }] };
    catalog["catalog/weather/temperature/collection.json"] = { type: "Collection", id: "weather/temperature", title: "Temperature", links: [] };
    expect((await call(handler, "PATCH", "/api/portal/items/weather%2Ftemperature/details", admin, { title: "Air temperature" })).status).toBe(204);
    expect(catalog["catalog/weather/temperature/collection.json"]!.title).toBe("Air temperature");
    expect((await call(handler, "PATCH", "/api/portal/items/weather/temperature/details", admin, { title: "Highs" })).status).toBe(204);
    expect(catalog["catalog/weather/temperature/collection.json"]!.title).toBe("Highs");
  });

  it("lets people change their own name and picture, https only", async () => {
    const { handler } = setup();
    const res = await call(handler, "PATCH", "/api/portal/me", admin, { name: "Ada L.", imageUrl: "https://example.org/a.png", role: "viewer" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: "Ada L.", imageUrl: "https://example.org/a.png", role: "administrator" });
    expect((await call(handler, "PATCH", "/api/portal/me", admin, { imageUrl: "javascript:alert(1)" })).status).toBe(400);
    expect((await call(handler, "PATCH", "/api/portal/me", undefined, { name: "x" })).status).toBe(401);
  });

  it("lists a dataset only for the people it is shared with, and says its files stay public", async () => {
    const { handler, catalog, db } = setup();
    // A collection whose id isn't its folder's name, and one in a sub-catalog.
    (catalog["catalog/catalog.json"]!.links as unknown[]).push(
      { rel: "child", href: "./field-notes/collection.json", title: "Field notes" },
      { rel: "child", href: "./weather/catalog.json", title: "Weather" },
    );
    catalog["catalog/field-notes/collection.json"] = { type: "Collection", id: "survey", title: "Field survey", links: [] };
    catalog["catalog/weather/catalog.json"] = { type: "Catalog", id: "weather", links: [{ rel: "child", href: "./temperature/collection.json" }] };
    catalog["catalog/weather/temperature/collection.json"] = { type: "Collection", id: "weather/temperature", title: "Temperature", links: [] };
    const member = { sub: "member-sub", email: "member@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: member.email, role: "viewer" });
    await call(handler, "GET", "/api/portal/me", member);
    // Datasets recorded the way Add Data records them (public until shared otherwise).
    const portal = (
      portalModule.createPortal as unknown as (o: unknown) => {
        run: (c: unknown, fn: (e: { addItem: (id: string, s: unknown) => unknown }) => unknown) => Promise<unknown>;
      }
    )({ call: db.call, table: "portal", adminEmail: ADMIN });
    await portal.run(admin, (e) => e.addItem("survey", { access: "public" }));
    await portal.run(admin, (e) => e.addItem("weather/temperature", { access: "public" }));
    const children = async (path: string, who?: Record<string, unknown>) => {
      const res = await call(handler, "GET", path, who);
      expect(res.status, path).toBe(200);
      return (res.body.links as { rel: string; title?: string; href: string }[]).filter((l) => l.rel === "child").map((l) => l.href);
    };
    // Nothing shared narrowly yet: everyone gets the whole catalog.
    expect(await children("/catalog/catalog.json")).toEqual(["./parks/collection.json", "./field-notes/collection.json", "./weather/catalog.json"]);

    // Shared with the organization: members find it, visitors and signed-in strangers don't.
    const shared = await call(handler, "PUT", "/api/portal/items/survey/sharing", admin, { access: "org", groups: [] });
    expect(shared.status).toBe(200);
    expect(shared.body).toMatchObject({ access: "org", filesPublic: true });
    expect((await call(handler, "GET", "/api/portal/items/survey/sharing", admin)).body.filesPublic).toBe(true);
    expect(await children("/catalog/catalog.json", member)).toContain("./field-notes/collection.json");
    expect(await children("/catalog/catalog.json", admin)).toContain("./field-notes/collection.json");
    for (const who of [undefined, stranger]) {
      const res = await call(handler, "GET", "/catalog/catalog.json", who);
      expect(JSON.stringify(res.body)).not.toMatch(/field-notes|Field notes/);
      expect(res.body.links.length).toBe(2); // only the hidden child goes
    }

    // Owner only plus a group the member isn't in: the member doesn't find it any more.
    const group = await call(handler, "POST", "/api/portal/groups", admin, { title: "Field team", access: "private", join: "invite" });
    await call(handler, "PUT", "/api/portal/items/survey/sharing", admin, { access: "private", groups: [group.body.id] });
    expect(await children("/catalog/catalog.json", member)).not.toContain("./field-notes/collection.json");
    expect(await children("/catalog/catalog.json", admin)).toContain("./field-notes/collection.json");

    // A sub-catalog is filtered the same way when it is read.
    await call(handler, "PUT", "/api/portal/items/weather%2Ftemperature/sharing", admin, { access: "org", groups: [] });
    expect(await children("/catalog/weather/catalog.json")).toEqual([]);
    expect(await children("/catalog/weather/catalog.json", member)).toEqual(["./temperature/collection.json"]);

    // Visitors share one cached copy for a minute; anything read with a token is never kept.
    const raw = (headers: Record<string, string>) =>
      handler({ rawPath: "/catalog/catalog.json", rawQueryString: "", requestContext: { http: { method: "GET" } }, headers }) as unknown as Promise<{
        headers: Record<string, string>;
      }>;
    expect((await raw({})).headers["cache-control"]).toBe("public, max-age=0, s-maxage=60");
    expect((await raw({ authorization: `Bearer ${token(privateKey, { aud: CLIENT, ...member })}` })).headers["cache-control"]).toBe("no-store");
    // An expired token reads the catalog as a visitor would, rather than failing the site.
    const expired = await handler({
      rawPath: "/catalog/catalog.json",
      requestContext: { http: { method: "GET" } },
      headers: { authorization: `Bearer ${token(privateKey, { aud: CLIENT, ...member, exp: 1 })}` },
    });
    expect(expired.statusCode).toBe(200);
    expect(expired.body).not.toContain("field-notes");
  });

  it("protects a dataset's files on request: moves them, lists them for its people with cookies, and opens them again", async () => {
    const { handler, catalog, db, written, tasks } = setup({
      cookieKeyParameter: "/regolith/test/cookie-signing-key",
      cookieKeyPairId: "K123",
      protectedCacheMs: 0,
    });
    (catalog["catalog/catalog.json"]!.links as unknown[]).push({ rel: "child", href: "./field-notes/collection.json", title: "Field survey" });
    catalog["catalog/field-notes/collection.json"] = { type: "Collection", id: "survey", title: "Field survey", links: [] };
    const member = { sub: "member-sub", email: "member@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: member.email, role: "viewer" });
    await call(handler, "GET", "/api/portal/me", member);
    const portal = (
      portalModule.createPortal as unknown as (o: unknown) => {
        run: (c: unknown, fn: (e: { addItem: (id: string, s: unknown) => unknown }) => unknown) => Promise<unknown>;
      }
    )({ call: db.call, table: "portal", adminEmail: ADMIN });
    await portal.run(admin, (e) => e.addItem("survey", { access: "public" }));
    const raw = (method: string, rawPath: string, who?: Record<string, unknown>) =>
      handler({
        rawPath,
        rawQueryString: "",
        requestContext: { http: { method } },
        headers: who ? { authorization: `Bearer ${token(privateKey, { aud: CLIENT, ...who })}` } : {},
      }) as unknown as Promise<{ statusCode: number; body: string; cookies?: string[] }>;

    // Public: nothing to protect. Shared with the organization and protected: a protect job starts.
    expect((await call(handler, "GET", "/api/portal/items/survey/sharing", admin)).body).toMatchObject({ protectFiles: false, filesPublic: true });
    const res = await call(handler, "PUT", "/api/portal/items/survey/sharing", admin, { access: "org", groups: [], protectFiles: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ access: "org", protectFiles: true, filesMoving: true, filesPublic: false });
    const job = written[`jobs/${tasks.at(-1)}/job.json`] as { kind: string; target: Record<string, unknown> };
    expect(job).toMatchObject({ kind: "protect", target: { collection: "survey", path: "field-notes", parentKey: "catalog/catalog.json" } });
    // While it moves, the dialog says so and won't start another move.
    expect((await call(handler, "GET", "/api/portal/items/survey/sharing", admin)).body).toMatchObject({ filesMoving: true });
    expect((await call(handler, "PUT", "/api/portal/items/survey/sharing", admin, { access: "org", groups: [], protectFiles: false })).status).toBe(409);

    // The worker has moved it (catalog_ops.py): gone from catalog/, recorded in protected/.
    catalog["catalog/catalog.json"]!.links = (catalog["catalog/catalog.json"]!.links as { href: string }[]).filter((l) => !l.href.includes("field-notes"));
    catalog["restricted/field-notes/collection.json"] = catalog["catalog/field-notes/collection.json"]!;
    delete catalog["catalog/field-notes/collection.json"];
    written["protected/survey.json"] = {
      ...(written["protected/survey.json"] as object),
      state: "protected",
      parentLinks: [{ rel: "child", href: "./field-notes/collection.json", title: "Field survey" }],
    };
    expect((await call(handler, "GET", "/api/portal/items/survey/sharing", admin)).body).toMatchObject({ protectFiles: true, filesPublic: false });
    expect((await call(handler, "GET", "/api/portal/items/survey/sharing", admin)).body.filesMoving).toBeUndefined();

    // Members get the dataset back in their catalog, pointing into restricted/, and the cookies for that folder only.
    for (const who of [admin, member]) {
      const page = await raw("GET", "/catalog/catalog.json", who);
      expect(JSON.parse(page.body).links).toContainEqual({ rel: "child", href: "../restricted/field-notes/collection.json", title: "Field survey" });
      expect(page.cookies?.length).toBe(3);
      for (const c of page.cookies ?? []) expect(c).toMatch(/; Path=\/restricted\/field-notes\/; Secure; HttpOnly; SameSite=Strict; Max-Age=900$/);
      expect(page.cookies?.join()).toContain("CloudFront-Key-Pair-Id=K123");
    }
    // Visitors and strangers get neither.
    for (const who of [undefined, stranger]) {
      const page = await raw("GET", "/catalog/catalog.json", who);
      expect(page.body).not.toMatch(/field-notes|Field survey|restricted/);
      expect(page.cookies).toBeUndefined();
    }
    // The viewer renews the cookies, and clears them on sign-out.
    const renewed = await raw("GET", "/api/access", member);
    expect(JSON.parse(renewed.body)).toEqual({ datasets: 1, expiresIn: 900 });
    expect(renewed.cookies?.length).toBe(3);
    expect((await raw("GET", "/api/access", stranger)).statusCode).toBe(401);
    const cleared = await raw("DELETE", "/api/access");
    expect(cleared.cookies?.every((c) => c.includes("Path=/restricted/field-notes/") && c.endsWith("Max-Age=0"))).toBe(true);

    // Signed links for desktop tools: anyone who may see it, 1 to 7 days, for that folder only; logged.
    const links = await call(handler, "POST", "/api/portal/items/survey/links", member, { days: 7 });
    expect(links.status).toBe(200);
    expect(links.body.query).toMatch(/^Policy=[^&]+&Signature=[^&]+&Key-Pair-Id=K123$/);
    const policy = JSON.parse(
      Buffer.from(links.body.query.split("&")[0].slice(7).replace(/-/g, "+").replace(/_/g, "=").replace(/~/g, "/"), "base64").toString(),
    );
    expect(policy.Statement[0].Resource).toBe("https://*/restricted/field-notes/*");
    expect(policy.Statement[0].Condition.DateLessThan["AWS:EpochTime"] * 1000).toBe(Date.parse(links.body.expires));
    expect(Date.parse(links.body.expires) - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    expect((await call(handler, "POST", "/api/portal/items/survey/links", member, { days: 8 })).status).toBe(400);
    expect((await call(handler, "POST", "/api/portal/items/survey/links", stranger, { days: 1 })).status).not.toBe(200);
    expect((await call(handler, "POST", "/api/portal/items/parks/links", admin, { days: 1 })).status).toBe(409);
    expect((await call(handler, "GET", "/api/portal/activity", admin)).body[0]).toMatchObject({ action: "item.links", target: { id: "survey" }, detail: "7" });

    // Its details still edit, in restricted/.
    expect((await call(handler, "PATCH", "/api/portal/items/survey/details", admin, { title: "Field survey 2" })).status).toBe(204);
    expect(catalog["restricted/field-notes/collection.json"]!.title).toBe("Field survey 2");
    // Add Data won't publish a public copy over it.
    const publish = await call(handler, "POST", "/api/jobs", admin, {
      kind: "publish",
      source: { type: "url", url: "https://example.org/a.geojson" },
      target: { collection: "survey", replace: true },
    });
    expect(publish.status).toBe(409);

    // Public again: the files move back.
    const opened = await call(handler, "PUT", "/api/portal/items/survey/sharing", admin, { access: "public", groups: [] });
    expect(opened.body).toMatchObject({ access: "public", protectFiles: false, filesMoving: true });
    expect(written[`jobs/${tasks.at(-1)}/job.json`]).toMatchObject({
      kind: "unprotect",
      target: { collection: "survey", path: "field-notes", area: "restricted" },
    });
  });

  it("shares a web map all or nothing: lists narrower layers, and widens them only when asked", async () => {
    const { handler, db } = setup();
    const portal = (
      portalModule.createPortal as unknown as (o: unknown) => {
        run: (c: unknown, fn: (e: { addItem: (id: string, s: unknown) => unknown }) => unknown) => Promise<unknown>;
      }
    )({ call: db.call, table: "portal", adminEmail: ADMIN });
    await portal.run(admin, (e) => e.addItem("survey", { access: "private" }));
    const saved = await call(handler, "POST", "/api/maps", admin, {
      map: {
        title: "Wells map",
        layers: [
          { collection: "survey", title: "Field survey" },
          { collection: "parks", title: "Parks" },
        ],
      },
    });
    expect(saved.status).toBe(200);
    const id = saved.body.id as string;
    const refused = await call(handler, "PUT", `/api/portal/items/${id}/sharing`, admin, { access: "org", groups: [] });
    expect(refused.status).toBe(409);
    expect(refused.body.layers).toEqual([{ id: "survey", title: "Field survey", access: "private" }]);
    // Nothing changed: neither the map nor the layer.
    expect((await call(handler, "GET", `/api/portal/items/${id}/sharing`, admin)).body.access).toBe("private");
    expect((await call(handler, "GET", "/api/portal/items/survey/sharing", admin)).body.access).toBe("private");
    const both = await call(handler, "PUT", `/api/portal/items/${id}/sharing`, admin, { access: "org", groups: [], shareLayers: true });
    expect(both.status).toBe(200);
    expect((await call(handler, "GET", "/api/portal/items/survey/sharing", admin)).body.access).toBe("org");
    // Already as wide: no question asked.
    expect((await call(handler, "PUT", `/api/portal/items/${id}/sharing`, admin, { access: "private", groups: [] })).status).toBe(200);
  });

  it("answers only catalog documents inside the catalog's folder on the catalog route", () => {
    const keyOf = (listingModule as unknown as { catalogKeyOf: (p: string, prefix: string) => string | null }).catalogKeyOf;
    expect(keyOf("/catalog/catalog.json", "catalog")).toBe("catalog/catalog.json");
    expect(keyOf("/catalog/weather/catalog.json", "catalog")).toBe("catalog/weather/catalog.json");
    for (const p of [
      "/catalog/parks/collection.json",
      "/catalog/../work/catalog.json",
      "/catalog//x/catalog.json",
      "/viewer/catalog.json",
      "/catalog/a/./catalog.json",
    ]) {
      expect(keyOf(p, "catalog"), p).toBeNull();
    }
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
    // The email stays out of the public catalog.
    expect(job.details.publisher).toEqual({ name: "Ada Admin" });
    expect(job.requestedBy).toBe("admin-sub");
    expect(tasks).toEqual([res.body.id]);
    expect((await call(handler, "GET", `/api/jobs/${res.body.id}`, admin)).body.state).toBe("queued");
    expect((await call(handler, "GET", "/api/jobs/..%2Fx", admin)).status).toBe(400);
    // A malformed escape is the caller's mistake, not a server error.
    expect((await call(handler, "GET", "/api/maps/%E0%A4%A", admin)).status).toBe(400);
    expect((await call(handler, "GET", "/api/portal/groups/%E0%A4%A", admin)).status).toBe(400);
  });

  it("makes the publisher the owner of a new dataset, and lets only its owner or an administrator add to it or replace it", async () => {
    const { handler, written } = setup();
    const pub = { sub: "pub-sub", name: "Pat Publisher", email: "pat@example.org", email_verified: true };
    const other = { sub: "other-sub", name: "Oli", email: "oli@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: pub.email, role: "publisher" });
    await call(handler, "POST", "/api/portal/users", admin, { email: other.email, role: "publisher" });
    const publish = (who: Record<string, unknown>, target: Record<string, unknown>) =>
      call(handler, "POST", "/api/jobs", who, { kind: "publish", source: { type: "url", url: "https://example.org/trails.zip" }, target, details: {} });
    const made = await publish(pub, { collection: "trails" });
    expect(made.status).toBe(200);
    written[`jobs/${made.body.id}/status.json`] = {
      id: made.body.id,
      kind: "publish",
      state: "succeeded",
      result: { datasets: [{ id: "trails", title: "Trails" }] },
    };
    expect((await call(handler, "GET", `/api/jobs/${made.body.id}`, pub)).status).toBe(200);
    expect((await call(handler, "GET", "/api/portal/items/mine", pub)).body).toEqual(["trails"]);
    const log = (await call(handler, "GET", "/api/portal/activity", admin)).body as { action: string; target?: { id: string } }[];
    expect(log.filter((a) => a.action === "item.add" && a.target?.id === "trails")).toHaveLength(1);
    // Following the job again changes nothing.
    await call(handler, "GET", `/api/jobs/${made.body.id}`, pub);
    expect((await call(handler, "GET", "/api/portal/items/mine", pub)).body).toEqual(["trails"]);
    // The owner may add to it and replace it; another publisher may not, nor touch a dataset nobody owns.
    expect((await publish(pub, { collection: "trails", append: true })).status).toBe(200);
    expect((await publish(pub, { collection: "trails", append: true, replace: true })).status).toBe(200);
    expect((await publish(other, { collection: "trails", append: true })).status).toBe(403);
    expect((await publish(other, { collection: "trails", replace: true })).status).toBe(403);
    expect((await publish(pub, { collection: "parks", append: true })).status).toBe(403);
    expect((await publish(pub, { append: true })).status).toBe(403);
    // An administrator may change any dataset.
    expect((await publish(admin, { collection: "parks", append: true })).status).toBe(200);
    expect((await publish(admin, { collection: "trails", replace: true })).status).toBe(200);
  });

  describe("saved web maps", () => {
    const viewer = { sub: "viewer-sub", name: "Vi", email: "viewer@example.org", email_verified: true };
    const pub = { sub: "pub-sub", name: "Pat Publisher", email: "pat@example.org", email_verified: true };
    const doc = (title: string, layers: unknown[] = [{ collection: "parks" }]) => ({ map: { version: 1, title, layers } });
    async function org() {
      const s = setup();
      await call(s.handler, "POST", "/api/portal/users", admin, { email: viewer.email, role: "viewer" });
      await call(s.handler, "POST", "/api/portal/users", admin, { email: pub.email, role: "publisher" });
      return s;
    }

    it("saves a map as a private item of its creator, and hides it from everyone else exactly like a missing one", async () => {
      const { handler, written } = await org();
      const made = await call(handler, "POST", "/api/maps", pub, doc("Parks"));
      expect(made.status).toBe(200);
      expect(made.body).toMatchObject({ map: { title: "Parks" }, owner: { id: "pub-sub", name: "Pat Publisher" }, revision: 1, canEdit: true });
      expect(made.body.id).toMatch(/^map-/);
      expect(written[`maps/${made.body.id}.json`]).toMatchObject({ owner: "pub-sub" });
      expect((await call(handler, "GET", "/api/portal/items/mine", pub)).body).toEqual([made.body.id]);

      const hidden = await call(handler, "GET", `/api/maps/${made.body.id}`, viewer);
      const missing = await call(handler, "GET", "/api/maps/map-00000000-0000-0000-0000-000000000000", viewer);
      expect(hidden).toEqual(missing);
      expect(hidden.status).toBe(404);
      expect((await call(handler, "GET", `/api/maps/${made.body.id}`)).status).toBe(404);
      expect((await call(handler, "GET", "/api/maps", viewer)).body).toEqual({ maps: [] });
      expect((await call(handler, "GET", "/api/maps")).body).toEqual({ maps: [] });
      expect((await call(handler, "GET", "/api/maps", pub)).body.maps.map((m: { id: string }) => m.id)).toEqual([made.body.id]);
    });

    it("shares a map with the organization or everyone through the portal, and reads public maps signed out", async () => {
      const { handler } = await org();
      const { body: m } = await call(handler, "POST", "/api/maps", pub, doc("Parks"));
      expect((await call(handler, "PUT", `/api/portal/items/${m.id}/sharing`, pub, { access: "org", groups: [] })).status).toBe(200);
      expect((await call(handler, "GET", `/api/maps/${m.id}`, viewer)).body).toMatchObject({ map: { title: "Parks" }, canEdit: false });
      expect((await call(handler, "GET", `/api/maps/${m.id}`)).status).toBe(404);
      expect((await call(handler, "PUT", `/api/portal/items/${m.id}/sharing`, pub, { access: "public", groups: [] })).status).toBe(200);
      expect((await call(handler, "GET", "/api/maps")).body.maps.map((x: { id: string }) => x.id)).toEqual([m.id]);
      // An invalid token is refused, not read as signed out.
      const res = await handler({ rawPath: "/api/maps", requestContext: { http: { method: "GET" } }, headers: { authorization: "Bearer nonsense" } });
      expect(res.statusCode).toBe(401);
    });

    it("never names a layer the reader can't see", async () => {
      const { handler, db } = await org();
      // A dataset only its owner may see, recorded the way Add Data records datasets.
      const portal = (
        portalModule.createPortal as unknown as (o: unknown) => {
          run: (c: unknown, fn: (e: { addItem: (id: string) => unknown }) => unknown) => Promise<unknown>;
        }
      )({
        call: db.call,
        table: "portal",
        adminEmail: ADMIN,
      });
      await portal.run(admin, (e) => e.addItem("secret-sites"));
      const { body: m } = await call(handler, "POST", "/api/maps", admin, doc("Mixed", [{ collection: "parks" }, { collection: "secret-sites" }]));
      // Shared all or nothing, then one layer made narrower again afterwards: readers still never see it.
      expect((await call(handler, "PUT", `/api/portal/items/${m.id}/sharing`, admin, { access: "public", groups: [], shareLayers: true })).status).toBe(200);
      await call(handler, "PUT", "/api/portal/items/secret-sites/sharing", admin, { access: "private", groups: [] });
      expect((await call(handler, "GET", `/api/maps/${m.id}`, admin)).body.map.layers).toHaveLength(2);
      const seen = await call(handler, "GET", `/api/maps/${m.id}`);
      expect(seen.body.map.layers).toEqual([{ collection: "parks" }]);
      expect(JSON.stringify((await call(handler, "GET", "/api/maps", viewer)).body)).not.toContain("secret-sites");
    });

    it("lets only the owner save over or delete a map, and refuses a stale save", async () => {
      const { handler, written } = await org();
      const { body: m } = await call(handler, "POST", "/api/maps", pub, doc("Parks"));
      await call(handler, "PUT", `/api/portal/items/${m.id}/sharing`, pub, { access: "org", groups: [] });
      expect((await call(handler, "PUT", `/api/maps/${m.id}`, viewer, { ...doc("Mine now"), revision: 1 })).status).toBe(403);
      expect((await call(handler, "DELETE", `/api/maps/${m.id}`, viewer)).status).toBe(403);
      const saved = await call(handler, "PUT", `/api/maps/${m.id}`, pub, { ...doc("Parks v2"), revision: 1 });
      expect(saved.body).toMatchObject({ revision: 2, map: { title: "Parks v2" } });
      expect((await call(handler, "PUT", `/api/maps/${m.id}`, pub, { ...doc("Parks v3"), revision: 1 })).status).toBe(409);
      expect((await call(handler, "PUT", `/api/maps/${m.id}`, pub, { map: { title: " ", layers: [] } })).status).toBe(400);
      expect((await call(handler, "DELETE", `/api/maps/${m.id}`, pub)).status).toBe(204);
      expect(written[`maps/${m.id}.json`]).toBeUndefined();
      expect((await call(handler, "GET", "/api/portal/items/mine", pub)).body).toEqual([]);
    });

    it("needs a member whose role may create content to save a new map", async () => {
      const { handler } = await org();
      expect((await call(handler, "POST", "/api/maps", undefined, doc("x"))).status).toBe(401);
      expect((await call(handler, "POST", "/api/maps", stranger, doc("x"))).status).toBe(401);
      expect((await call(handler, "POST", "/api/maps", viewer, doc("x"))).status).toBe(403);
    });

    it("never serves a map document the portal has no record of", async () => {
      const { handler, written } = await org();
      const id = "map-11111111-1111-1111-1111-111111111111";
      written[`maps/${id}.json`] = { id, ...doc("Orphan"), owner: "pub-sub", revision: 1 };
      expect((await call(handler, "GET", `/api/maps/${id}`)).status).toBe(404);
      expect((await call(handler, "GET", "/api/maps", admin)).body).toEqual({ maps: [] });
    });
  });

  it("shows the install receipt to administrators only, live from this stack", async () => {
    const { handler, cfCalls } = setup({ stackId: "arn:aws:cloudformation:us-east-1:111122223333:stack/Regolith/abc", version: "v1.2.3" });
    const viewer = { sub: "viewer-sub", name: "Vi", email: "viewer@example.org", email_verified: true };
    const publisher = { sub: "pub-sub", name: "Pat", email: "pub@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: viewer.email, name: "Vi", role: "viewer" });
    await call(handler, "POST", "/api/portal/users", admin, { email: publisher.email, name: "Pat", role: "publisher" });
    expect((await call(handler, "GET", "/api/receipt")).status).toBe(401);
    expect((await call(handler, "GET", "/api/receipt", stranger)).status).toBe(401);
    expect((await call(handler, "GET", "/api/receipt", viewer)).status).toBe(403);
    expect((await call(handler, "GET", "/api/receipt", publisher)).status).toBe(403);
    expect(cfCalls).toEqual([]);
    const res = await call(handler, "GET", "/api/receipt", admin);
    expect(res.status).toBe(200);
    expect(cfCalls.map((c) => c.StackName)).toEqual([
      "arn:aws:cloudformation:us-east-1:111122223333:stack/Regolith/abc",
      "arn:aws:cloudformation:us-east-1:111122223333:stack/Regolith/abc",
    ]);
    expect(res.body.stack).toMatchObject({ name: "Regolith", status: "UPDATE_COMPLETE", parameters: [{ key: "SignIn", value: "Cognito" }] });
    expect(res.body.consoleUrl).toContain("cloudformation/home?region=us-east-1#/stacks/stackinfo?stackId=");
    // The id every resource is tagged with (regolith:deployment) and the release it runs.
    expect(res.body.deployment).toEqual({ id: "abc", version: "v1.2.3" });
    expect(res.body.resources).toEqual([
      expect.objectContaining({ logicalId: "CatalogBucket5819BC2E", physicalId: "regolith-catalogbucket-abc", component: "catalog", title: "Catalog bucket" }),
      expect.objectContaining({ logicalId: "Mystery", component: "other" }),
    ]);
  });

  it("deletes the site only for an administrator who typed the stack's name, and keeps the catalog unless asked", async () => {
    const removed: unknown[] = [];
    const stackId = "arn:aws:cloudformation:us-east-1:111122223333:stack/Regolith/abc";
    const { handler } = setup({ stackId, siteRemover: "Regolith-remover" }, { removeSite: async (p: unknown) => void removed.push(p) });
    const publisher = { sub: "pub-sub", name: "Pat", email: "pub@example.org", email_verified: true };
    await call(handler, "POST", "/api/portal/users", admin, { email: publisher.email, name: "Pat", role: "publisher" });
    const ask = { confirm: "Regolith", deleteData: false };
    expect((await call(handler, "POST", "/api/site/delete", undefined, ask)).status).toBe(401);
    expect((await call(handler, "POST", "/api/site/delete", stranger, ask)).status).toBe(401);
    expect((await call(handler, "POST", "/api/site/delete", publisher, ask)).status).toBe(403);
    expect((await call(handler, "POST", "/api/site/delete", admin, { ...ask, confirm: "regolith" })).status).toBe(400);
    expect((await call(handler, "POST", "/api/site/delete", admin, { confirm: "Regolith" })).status).toBe(400);
    expect((await call(handler, "POST", "/api/site/delete", admin, { ...ask, deleteData: "true" })).status).toBe(400);
    expect(removed).toEqual([]);
    const res = await call(handler, "POST", "/api/site/delete", admin, ask);
    expect(res.status).toBe(202);
    expect(res.body.consoleUrl).toBe(
      "https://us-east-1.console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks/stackinfo?stackId=" + encodeURIComponent(stackId),
    );
    expect(removed).toEqual([{ deleteData: false }]);
  });

  it("won't promise to keep a catalog the stack was installed to delete", async () => {
    const removed: unknown[] = [];
    const { handler } = setup(
      { stackId: "arn:aws:cloudformation:us-east-1:111122223333:stack/Regolith/abc", siteRemover: "r", catalogOnDelete: "Delete" },
      { removeSite: async (p: unknown) => void removed.push(p) },
    );
    expect((await call(handler, "POST", "/api/site/delete", admin, { confirm: "Regolith", deleteData: false })).status).toBe(409);
    expect((await call(handler, "POST", "/api/site/delete", admin, { confirm: "Regolith", deleteData: true })).status).toBe(202);
    expect(removed).toEqual([{ deleteData: true }]);
  });

  it("says plainly when sign-in is off", async () => {
    const handler = createHandler({ settings: { ...settings, issuer: "" }, aws: {} });
    expect((await call(handler, "GET", "/api/session", admin)).status).toBe(503);
  });
});
