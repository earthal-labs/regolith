// Protected datasets (docs/sharing.md, "Protected files"). A dataset whose files are protected lives in
// restricted/<path>/ instead of catalog/<path>/, and CloudFront serves it only with a signed cookie for that folder.
// The worker moves it (ingest/regolith_ingest/catalog_ops.py) and keeps a record of where it went in the work bucket,
// protected/<id>.json. This module reads those records, gives each person cookies for the protected datasets they
// may see, and puts those datasets back into the catalog documents that person is served.
import { posix } from "node:path";
import { RESTRICTED_PREFIX, restrictedPath, signedCookies, signedQuery } from "./cookies.mjs";

export const RECORDS_PREFIX = "protected/";
const RECORDS_TTL_MS = 10_000;

/**
 * @param {{
 *   listWork(prefix: string): Promise<{ key: string }[]>,
 *   getJson(key: string): Promise<any>,
 *   putJson(key: string, doc: unknown): Promise<void>,
 *   getParameter?(name: string): Promise<string>,
 * }} aws
 * @param {{ cookieKeyParameter?: string, cookieKeyPairId?: string, protectedCacheMs?: number }} settings
 */
export function createProtection(aws, settings, now = () => Date.now()) {
  const ttl = settings.protectedCacheMs ?? RECORDS_TTL_MS;
  let cache = null;
  let privateKey = null;

  /** Every protected (or moving) dataset's record, by item id. Read again after a few seconds. */
  async function records() {
    if (cache && now() - cache.at < ttl) return cache.byId;
    const keys = (await aws.listWork(RECORDS_PREFIX)).map((o) => o.key).filter((k) => k.endsWith(".json"));
    const docs = await Promise.all(keys.map((k) => aws.getJson(k)));
    const byId = new Map();
    for (const doc of docs) if (doc && typeof doc.id === "string" && typeof doc.path === "string") byId.set(doc.id, doc);
    cache = { at: now(), byId };
    return byId;
  }

  return {
    records,
    async record(id) {
      return (await records()).get(id) ?? null;
    },
    /** Notes a move the API just started, so the share dialog says the files are moving before the worker begins. */
    async startMove(id, fields) {
      const key = `${RECORDS_PREFIX}${id}.json`;
      const old = (await aws.getJson(key)) ?? {};
      await aws.putJson(key, { ...old, ...fields, id, state: "moving" });
      cache = null;
    },
    /** The protected datasets this person may see (canSee), whose files have finished moving. */
    async visible(canSee) {
      return [...(await records()).values()].filter((r) => r.state === "protected" && canSee(r.id));
    },
    /** Signed cookies for those datasets' folders, or none when the stack has no signing key. */
    async cookies(visible) {
      if (!visible.length || !settings.cookieKeyParameter || !settings.cookieKeyPairId || !aws.getParameter) return [];
      privateKey ??= await aws.getParameter(settings.cookieKeyParameter);
      return signedCookies({ itemIds: visible.map((r) => r.path), host: "*", keyPairId: settings.cookieKeyPairId, privateKey });
    },
    /** A signed query for one protected dataset's files, `days` long (the caller checked who may see it). */
    async links(record, days) {
      if (!settings.cookieKeyParameter || !settings.cookieKeyPairId || !aws.getParameter) return null;
      privateKey ??= await aws.getParameter(settings.cookieKeyParameter);
      return signedQuery({ itemId: record.path, keyPairId: settings.cookieKeyPairId, privateKey, days, now: new Date(now()) });
    },
    /** Cookies that clear every protected folder's cookies (sign-out). */
    async clearCookies() {
      const attrs = "Secure; HttpOnly; SameSite=Strict; Max-Age=0";
      return [...(await records()).values()].flatMap((r) => {
        const path = restrictedPath(r.path);
        return ["CloudFront-Policy", "CloudFront-Signature", "CloudFront-Key-Pair-Id"].map((name) => `${name}=; Path=${path}; ${attrs}`);
      });
    },
  };
}

/**
 * The catalog document at `key` with child links to the protected datasets it used to link, for the ones this
 * person may see. Their links now point into restricted/, which opens only with their cookies.
 */
export function withProtected(doc, key, visible) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.links)) return doc;
  const here = visible.filter((r) => (r.parentKey ?? "") === key);
  if (!here.length) return doc;
  const dir = posix.dirname(key);
  const links = here.flatMap((r) => {
    const href = posix.relative(dir, `${RESTRICTED_PREFIX}/${r.path}/collection.json`);
    const kept = Array.isArray(r.parentLinks) && r.parentLinks.length ? r.parentLinks : [{ rel: "child" }];
    return kept.map((link) => ({ ...link, rel: "child", href }));
  });
  return { ...doc, links: [...doc.links, ...links] };
}

/** A protected dataset's collection document key, for edits made on its item page. */
export function protectedKey(record) {
  return `${RESTRICTED_PREFIX}/${record.path}/collection.json`;
}
