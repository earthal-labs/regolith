import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
// Plain JavaScript, shipped to Lambda (or run by CI) as is. Its inferred types are loose, so the tests call it through these.
import * as apiModule from "../lambda/api/index.mjs";
import * as oidcModule from "../lambda/api/oidc.mjs";
import * as smokeModule from "../../scripts/lib/signed-in.mjs";
import { fakeDynamo } from "./fake-dynamo.ts";

type Handler = (event: unknown) => Promise<{ statusCode: number; body?: string; headers?: Record<string, string>; cookies?: string[] }>;
type Doc = Record<string, unknown> & { links?: { rel: string; href: string; title?: string }[] };
type Job = { id: string; kind: string; source: { uploadId?: string; files?: string[] }; target: Record<string, string>; details?: { title?: string } };
type Result = { passed: string[]; problems: string[]; skipped?: string };
type FetchInit = { method?: string; headers?: Record<string, string>; body?: unknown };
const createHandler = apiModule.createHandler as unknown as (options: Record<string, unknown>) => Handler;
const AuthError = oidcModule.AuthError as unknown as new (message: string) => Error;
const signedInSmoke = smokeModule.signedInSmoke as unknown as (options: Record<string, unknown>) => Promise<Result>;
const cookieHeaderFor = smokeModule.cookieHeaderFor as unknown as (lines: string[], path: string) => string;
const smokeId = smokeModule.smokeId as unknown as (now?: Date, random?: number) => string;

const VIEWER = "https://stack.example/";
const ADMIN = { sub: "admin-sub", name: "Ada Admin", email: "boss@example.org", email_verified: true };
const VIEWER_MEMBER = { sub: "viewer-sub", name: "Vic Viewer", email: "vic@example.org", email_verified: true };
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const COOKIE_KEY = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const fromCloudfrontBase64 = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "=").replace(/~/g, "/"), "base64");

/**
 * A stack small enough to run in a test: the real API handler, with a worker that does what the ingest worker does to
 * the catalog (ingest/regolith_ingest/catalog_ops.py) and an edge that checks signatures as CloudFront does.
 * `leak` serves protected files to anyone; `failing` makes jobs of that kind fail.
 */
function stack(faults: { leak?: boolean; failing?: string } = {}) {
  const catalog: Record<string, Doc> = {
    "catalog/catalog.json": { type: "Catalog", id: "root", links: [{ rel: "child", href: "./parks/collection.json", title: "Parks" }] },
    "catalog/parks/collection.json": { type: "Collection", id: "parks", title: "Parks", links: [] },
  };
  const work: Record<string, unknown> = {};
  const uploads = new Set<string>();
  const queue: string[] = [];
  const ran: string[] = [];
  const db = fakeDynamo();
  const sessions: Record<string, Record<string, unknown>> = { "session-admin": ADMIN, "session-viewer": VIEWER_MEMBER };
  const handler = createHandler({
    settings: {
      issuer: "https://id.example.org",
      clientId: "regolith-viewer",
      adminEmail: ADMIN.email,
      region: "us-east-1",
      workBucket: "work",
      portalTable: "portal",
      cookieKeyParameter: "/regolith/test/cookie-signing-key",
      cookieKeyPairId: "K123",
      protectedCacheMs: 0,
    },
    verify: async (token: string) => {
      if (!sessions[token]) throw new AuthError("Sign in again.");
      return sessions[token];
    },
    aws: {
      dynamo: db.call,
      getJson: async (key: string) => work[key] ?? null,
      putJson: async (key: string, doc: unknown) => void (work[key] = doc),
      deleteJson: async (key: string) => void delete work[key],
      listWork: async (prefix: string) =>
        Object.keys(work)
          .filter((key) => key.startsWith(prefix))
          .map((key) => ({ key })),
      uploadUrl: (key: string) => `https://work.s3.amazonaws.com/${key}?X-Amz-Signature=x`,
      getCatalogJson: async (key: string) => (catalog[key] ? structuredClone(catalog[key]) : null),
      putCatalogJson: async (key: string, doc: Doc) => void (catalog[key] = doc),
      invalidate: async () => undefined,
      runTask: async (id: string) => void queue.push(id),
      getParameter: async () => COOKIE_KEY,
    },
  });

  /** The worker: runs every queued job to its end. */
  function runJobs() {
    for (const id of queue.splice(0)) {
      const job = work[`jobs/${id}/job.json`] as Job;
      ran.push(job.kind);
      const done = (state: string, more: Record<string, unknown> = {}) => void (work[`jobs/${id}/status.json`] = { id, kind: job.kind, state, ...more });
      if (job.kind === faults.failing) {
        done("failed", { error: "The worker stopped." });
        continue;
      }
      const { collection = "", path = collection } = job.target;
      // A protected dataset's place in the catalog is in its record, as the worker reads it.
      const record = work[`protected/${collection}.json`] as { parentKey?: string; parentLinks?: { rel: string; href: string }[] } | undefined;
      const parentKey = job.target.parentKey || record?.parentKey || "catalog/catalog.json";
      const parent = catalog[parentKey]!;
      const publicKeyOf = `catalog/${path}/collection.json`;
      const hiddenKey = `restricted/${path}/collection.json`;
      const linked = (l: { href: string }) => l.href === `./${path}/collection.json`;
      if (job.kind === "publish") {
        const sent = (job.source.files ?? []).every((name) => uploads.has(`uploads/${job.source.uploadId}/${name}`));
        if (!sent) {
          done("failed", { error: "The upload isn't in the work bucket." });
          continue;
        }
        const title = job.details?.title ?? collection;
        catalog[publicKeyOf] = { type: "Collection", id: collection, title, links: [] };
        parent.links!.push({ rel: "child", href: `./${path}/collection.json`, title });
        done("succeeded", { result: { datasets: [{ id: collection, title }] } });
      } else if (job.kind === "protect") {
        const parentLinks = parent.links!.filter(linked);
        parent.links = parent.links!.filter((l) => !linked(l));
        catalog[hiddenKey] = catalog[publicKeyOf]!;
        delete catalog[publicKeyOf];
        const key = `protected/${collection}.json`;
        work[key] = { ...record, id: collection, path, parentKey, state: "protected", parentLinks };
        done("succeeded");
      } else if (job.kind === "unprotect") {
        catalog[publicKeyOf] = catalog[hiddenKey]!;
        delete catalog[hiddenKey];
        parent.links!.push(...(record?.parentLinks ?? []));
        delete work[`protected/${collection}.json`];
        done("succeeded");
      } else if (job.kind === "delete") {
        delete catalog[job.target.area === "restricted" ? hiddenKey : publicKeyOf];
        parent.links = parent.links!.filter((l) => !linked(l));
        delete work[`protected/${collection}.json`];
        done("succeeded");
      }
    }
  }

  /** CloudFront's check of a signed cookie or query: our key, a policy for this address, not yet expired. */
  function signed(url: URL, cookie: string) {
    const cookies = Object.fromEntries(cookie.split("; ").map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
    const policy = url.searchParams.get("Policy") ?? cookies["CloudFront-Policy"];
    const signature = url.searchParams.get("Signature") ?? cookies["CloudFront-Signature"];
    const keyPair = url.searchParams.get("Key-Pair-Id") ?? cookies["CloudFront-Key-Pair-Id"];
    if (!policy || !signature || keyPair !== "K123") return false;
    const text = fromCloudfrontBase64(policy);
    if (!createVerify("RSA-SHA1").update(text).verify(publicKey, fromCloudfrontBase64(signature))) return false;
    const statement = JSON.parse(text.toString()).Statement[0];
    const resource = new RegExp(
      `^${String(statement.Resource)
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")}$`,
    );
    return resource.test(`${url.origin}${url.pathname}`) && statement.Condition.DateLessThan["AWS:EpochTime"] * 1000 > Date.now();
  }

  const requests: string[] = [];
  const fetchFn = async (address: string, init: FetchInit = {}) => {
    const url = new URL(address);
    const method = init.method ?? "GET";
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    requests.push(`${method} ${url.pathname}`);
    if (url.host === "work.s3.amazonaws.com") {
      if (method !== "PUT" || headers["content-type"] !== "application/octet-stream") return new Response("", { status: 403 });
      uploads.add(decodeURIComponent(url.pathname.slice(1)));
      return new Response("", { status: 200 });
    }
    const key = decodeURIComponent(url.pathname.slice(1));
    // The API answers /api/* and every catalog.json; the bucket answers the rest.
    if (key.startsWith("api/") || (key.startsWith("catalog/") && key.endsWith("catalog.json"))) {
      const res = await handler({
        rawPath: url.pathname,
        rawQueryString: url.search.slice(1),
        requestContext: { http: { method } },
        headers,
        body: typeof init.body === "string" ? init.body : undefined,
      });
      const out = new Headers(res.headers);
      for (const line of res.cookies ?? []) out.append("set-cookie", line);
      return new Response(res.statusCode === 204 ? null : (res.body ?? ""), { status: res.statusCode, headers: out });
    }
    const allowed = key.startsWith("catalog/") || (key.startsWith("restricted/") && (faults.leak || signed(url, headers.cookie ?? "")));
    return allowed && catalog[key] ? Response.json(catalog[key]) : new Response("AccessDenied", { status: 403 });
  };

  const api = async (session: string, method: string, path: string, body?: unknown) => {
    const res = await handler({
      rawPath: path,
      rawQueryString: "",
      requestContext: { http: { method } },
      headers: { authorization: `Bearer ${session}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
  };
  /** An access token as a member makes one on their Account page. */
  const accessToken = async (session = "session-admin") =>
    (await api(session, "POST", "/api/portal/me/tokens", { name: "Deploy smoke test", days: 365 })).body.token as string;
  const lines: string[] = [];
  const run = (token: string, more: Record<string, unknown> = {}) =>
    signedInSmoke({
      viewer: VIEWER,
      token,
      fetchFn,
      sleep: async () => runJobs(),
      id: "smoke-test-1",
      settleTries: 2,
      jobMinutes: 1,
      log: (l: string) => lines.push(l),
      ...more,
    });
  return { catalog, work, ran, requests, lines, faults, api, accessToken, run };
}

describe("signed-in smoke test", () => {
  it("publishes, protects, opens and deletes a dataset through the API, and passes when the stack behaves", async () => {
    const s = stack();
    const token = await s.accessToken();
    const { passed, problems, skipped } = await s.run(token);
    expect(problems).toEqual([]);
    expect(skipped).toBeUndefined();
    expect(s.ran).toEqual(["publish", "protect", "unprotect", "delete"]);
    expect(passed).toEqual([
      "the access token signs in as a member (got 200)",
      "Add Data hands out an upload address (got 200)",
      "the file uploads to the work bucket (got 200)",
      "Add Data starts a publish job (got 200)",
      "the worker publishes the dataset (succeeded)",
      "the published dataset has the id that was asked for (smoke-test-1)",
      "the new dataset is public at catalog/smoke-test-1/ (got 200)",
      "sharing with the organization starts protecting the files (got 200)",
      "the files move behind sign-in (moved)",
      "a signed-out visitor is refused the dataset's old address (got 403)",
      "a signed-out visitor is refused the protected files (got 403)",
      "the catalog a signed-out visitor reads doesn't name the protected dataset (got 200)",
      "the member's own catalog links the protected dataset (got 200)",
      "the API hands the member cookies for the dataset's folder (got 200)",
      "the member's cookies open the protected files (got 200)",
      "the API signs a link to the protected files (got 200)",
      "the signed link opens the protected files without signing in (got 200)",
      "making the dataset public starts opening its files (got 200)",
      "the files move back to the public catalog (moved)",
      "the dataset is public again at catalog/smoke-test-1/ (got 200)",
      "the owner deletes the dataset (succeeded)",
      "the deleted dataset is gone from the catalog (got 403)",
    ]);
    // Nothing is left behind, in the catalog or the portal.
    expect(Object.keys(s.catalog).sort()).toEqual(["catalog/catalog.json", "catalog/parks/collection.json"]);
    expect(JSON.stringify(s.catalog["catalog/catalog.json"])).not.toContain("smoke-test");
    expect(Object.keys(s.work).filter((k) => k.startsWith("protected/"))).toEqual([]);
    expect((await s.api("session-admin", "GET", "/api/portal/items/mine")).body).toEqual([]);
    // Actions logs are public: nothing printed carries the token, a cookie or a signed query.
    expect([...passed, ...s.lines].join("\n")).not.toMatch(/rgl_pat_|Policy=|Signature=|CloudFront-/);
  });

  it("fails when protected files open without access, and still removes its dataset", async () => {
    const s = stack({ leak: true });
    const { problems } = await s.run(await s.accessToken());
    expect(problems).toEqual(["a signed-out visitor is refused the protected files (got 200)"]);
    expect(s.ran.at(-1)).toBe("delete");
    expect(Object.keys(s.catalog)).toHaveLength(2);
  });

  it("reports a move that failed, and still removes its dataset", async () => {
    const s = stack({ failing: "protect" });
    const { passed, problems } = await s.run(await s.accessToken());
    expect(problems[0]).toBe("the files move behind sign-in (the move failed)");
    expect(passed.join("\n")).not.toContain("refused the protected files");
    expect(s.ran.at(-1)).toBe("delete");
    expect(Object.keys(s.catalog)).toHaveLength(2);
  });

  it("waits for a queued job rather than taking it for finished, and gives up on one that never ends", async () => {
    const s = stack();
    const token = await s.accessToken();
    // A worker that never starts: the publish job stays queued.
    const { passed, problems } = await s.run(token, { sleep: async () => undefined });
    expect(problems).toEqual(["the worker publishes the dataset (failed: still going after 1 minutes)"]);
    expect(passed.join("\n")).not.toContain("is public at");
  });

  it("stops at the first step for a token that isn't valid or whose member may not add data", async () => {
    const s = stack();
    expect((await s.run("rgl_pat_made-up")).problems).toEqual([
      "the access token signs in as a member (got 401: That access token isn't valid any more. Make a new one on your Account page.)",
    ]);
    await s.api("session-admin", "POST", "/api/portal/users", { email: VIEWER_MEMBER.email, role: "viewer" });
    const viewer = await s.run(await s.accessToken("session-viewer"));
    expect(viewer.problems).toHaveLength(1);
    expect(viewer.problems[0]).toMatch(/^Add Data hands out an upload address \(got 403: /);
    expect(s.ran).toEqual([]);
  });

  it("skips itself without a token, before any request", async () => {
    const s = stack();
    expect(await s.run("")).toEqual({ passed: [], problems: [], skipped: "no access token was given" });
    expect(s.requests).toEqual([]);
  });

  it("removes a dataset an earlier run left behind", async () => {
    const s = stack({ failing: "delete" });
    const token = await s.accessToken();
    // The worker couldn't delete the first run's dataset. The portal has forgotten it by then; the catalog hasn't.
    expect((await s.run(token, { id: "smoke-test-0" })).problems).toEqual(["the owner deletes the dataset (failed: The worker stopped.)"]);
    expect(s.catalog["catalog/smoke-test-0/collection.json"]).toBeDefined();
    expect((await s.api("session-admin", "GET", "/api/portal/items/mine")).body).toEqual([]);
    s.faults.failing = "";
    s.ran.length = 0;
    expect((await s.run(token)).problems).toEqual([]);
    expect(s.lines).toContain("removing smoke-test-0, left by an earlier run");
    expect(s.ran).toEqual(["delete", "publish", "protect", "unprotect", "delete"]);
    expect(Object.keys(s.catalog).sort()).toEqual(["catalog/catalog.json", "catalog/parks/collection.json"]);
  });

  it("picks one folder's cookies out of the API's answer, and makes ids the worker accepts", () => {
    const lines = [
      "CloudFront-Policy=p1; Path=/restricted/a/; Secure; HttpOnly; SameSite=Strict; Max-Age=900",
      "CloudFront-Signature=s1; Path=/restricted/a/; Secure; HttpOnly; SameSite=Strict; Max-Age=900",
      "CloudFront-Key-Pair-Id=K1; Path=/restricted/a/; Secure; HttpOnly; SameSite=Strict; Max-Age=900",
      "CloudFront-Policy=p2; Path=/restricted/ab/; Secure; HttpOnly; SameSite=Strict; Max-Age=900",
      "CloudFront-Policy=; Path=/restricted/a/; Secure; HttpOnly; SameSite=Strict; Max-Age=0",
    ];
    expect(cookieHeaderFor(lines, "/restricted/a/")).toBe("CloudFront-Policy=p1; CloudFront-Signature=s1; CloudFront-Key-Pair-Id=K1");
    expect(cookieHeaderFor(lines, "/restricted/b/")).toBe("");
    const id = smokeId(new Date("2026-12-18T17:55:02Z"), 0.5);
    expect(id).toBe("smoke-test-20261218175502-i000");
    // The worker's rule for a dataset id (ingest/regolith_ingest/jobs.py).
    for (const random of [0, 0.5, 0.999999]) expect(smokeId(new Date(), random)).toMatch(/^[a-z0-9][a-z0-9_-]{0,62}$/);
  });
});
