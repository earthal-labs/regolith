// Members, groups, sharing and featured content: regolith-ui's portal API (docs/portal-api.md in the library) at
// /api/portal/*. The rules themselves are the library's (createPortalEngine, claimMembership), run here on the state
// kept by ./portal-store.mjs. This file only maps HTTP to engine calls and proves who is calling.
import { claimMembership, createPortalEngine, emptyPortalState, itemDetailsFields } from "@earthal-labs/regolith-ui/core";
import { MAP_ID_RE } from "./maps.mjs";
import { createPortalStore } from "./portal-store.mjs";

export { emptyPortalState };

/** A portal call's failure, answered as { message } with its status. */
export class PortalHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** What the sign-in token says about the person, for claimMembership. */
export function signInClaims(claims, adminEmail) {
  const name =
    claims.name ?? ([claims.given_name, claims.family_name].filter(Boolean).join(" ") || claims.preferred_username || claims["cognito:username"] || undefined);
  return {
    sub: String(claims.sub ?? ""),
    email: typeof claims.email === "string" ? claims.email : undefined,
    emailVerified: claims.email_verified === true || claims.email_verified === "true",
    name: name ? String(name) : undefined,
    imageUrl: typeof claims.picture === "string" ? claims.picture : undefined,
    adminEmail: adminEmail || undefined,
    signedInAt: signedInAt(claims),
  };
}

/** When the person signed in: OIDC auth_time (kept across token refreshes), else the token's issue time. */
function signedInAt(claims) {
  const seconds = Number(claims.auth_time ?? claims.iat);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined;
}

/**
 * Runs fn(engine, member) for the signed-in person on the latest portal state, saving whatever it changed (and the
 * first-sign-in match). Returns { member, value }; member is null when the token matches nobody in the organization.
 * fn may run more than once if someone else saves at the same moment, so it must only touch the engine.
 */
export function createPortal({ call, table, adminEmail }) {
  const store = createPortalStore({ call, table, empty: () => emptyPortalState() });
  return {
    store,
    async run(claims, fn) {
      return store.update(async (state) => {
        const claim = claimMembership(state, signInClaims(claims, adminEmail));
        if (!claim.user) return { state: claim.state, result: { member: null }, changed: claim.changed };
        const engine = createPortalEngine(claim.state, { userId: claim.user.id });
        const value = await fn(engine, claim.user);
        const changed = engine.changed();
        return { state: changed ? engine.toState() : claim.state, result: { member: claim.user, value }, changed: claim.changed || changed };
      });
    },
    /**
     * Read-only: fn(engine) for the signed-in member, or for nobody (public items only) when there is no token or it
     * matches no member. Returns { member, value }.
     */
    async view(claims, fn) {
      if (claims) {
        const out = await this.run(claims, fn);
        if (out.member) return out;
      }
      const { state } = await store.load();
      return { member: null, value: await fn(createPortalEngine(state, { userId: null }), null) };
    },
  };
}

const seg = "([^/]+)";
// Dataset ids can hold a slash (a collection in a sub-folder, "weather/temperature"), sent as %2F; some front ends decode it
// before the function sees the path, so item routes take everything up to their last segment.
const itemSeg = "(.+)";
const ROUTES = [
  ["GET", "/me", (e) => e.me()],
  ["GET", "/roles", (e) => e.roles()],
  ["GET", "/users", (e, _p, q) => e.listUsers({ query: q.get("query") || undefined, role: q.get("role") || undefined, status: q.get("status") || undefined })],
  ["POST", "/users", (e, _p, _q, b) => e.inviteUser(b)],
  ["POST", "/users/bulk", (e, _p, _q, b) => inviteMany(e, b?.invitations)],
  ["PATCH", `/users/${seg}`, (e, [id], _q, b) => e.updateUser(id, b)],
  ["DELETE", `/users/${seg}`, (e, [id]) => e.removeUser(id)],
  ["PATCH", "/me", (e, _p, _q, b) => e.updateMe(b && typeof b === "object" ? { name: b.name, imageUrl: b.imageUrl } : {})],
  ["DELETE", "/me", (e) => e.deleteAccount()],
  ["GET", "/groups", (e, _p, q) => e.listGroups({ query: q.get("query") || undefined, member: q.get("member") === "true" })],
  ["POST", "/groups", (e, _p, _q, b) => e.createGroup(b)],
  ["GET", `/groups/${seg}`, async (e, [id]) => found(await e.getGroup(id), "That group doesn't exist or isn't shared with you.")],
  ["PATCH", `/groups/${seg}`, (e, [id], _q, b) => e.updateGroup(id, b)],
  ["DELETE", `/groups/${seg}`, (e, [id]) => e.deleteGroup(id)],
  ["GET", `/groups/${seg}/members`, (e, [id]) => e.groupMembers(id)],
  ["POST", `/groups/${seg}/members`, (e, [id], _q, b) => e.addGroupMembers(id, Array.isArray(b.userIds) ? b.userIds : [])],
  ["PATCH", `/groups/${seg}/members/${seg}`, (e, [id, user], _q, b) => e.setGroupMemberRole(id, user, b.role)],
  ["DELETE", `/groups/${seg}/members/${seg}`, (e, [id, user]) => e.removeGroupMember(id, user)],
  ["POST", `/groups/${seg}/join`, (e, [id]) => e.joinGroup(id)],
  ["POST", `/groups/${seg}/leave`, (e, [id]) => e.leaveGroup(id)],
  ["GET", `/groups/${seg}/items`, (e, [id]) => e.groupItems(id)],
  ["GET", "/items/mine", (e) => e.myItems()],
  ["GET", `/items/${itemSeg}/sharing`, async (e, [id]) => found(await e.getSharing(id), "That dataset doesn't exist or isn't shared with you.")],
  ["PUT", `/items/${itemSeg}/sharing`, (e, [id], _q, b) => setSharing(e, id, b)],
  ["PATCH", `/items/${itemSeg}/details`, (e, [id], _q, b) => itemDetailsEdit(e, id, b)],
  ["GET", "/featured", (e) => e.getFeatured()],
  ["PUT", "/featured", (e, _p, _q, b) => e.setFeatured(b)],
].map(([method, pattern, fn]) => ({ method, re: new RegExp(`^${pattern}$`), fn }));

/** The most invitations one bulk request takes; the library's dialog sends batches of 50. */
export const MAX_BULK_INVITES = 100;

/**
 * Many invitations at once (regolith-ui's POST /users/bulk): each is saved or refused on its own, in order, as
 * { email, ok: true, user } or { email, ok: false, message, status }. A refused one leaves the state as it was.
 */
async function inviteMany(engine, list) {
  if (!Array.isArray(list)) throw new PortalHttpError(400, "Send { invitations: [...] }.");
  if (list.length > MAX_BULK_INVITES) throw new PortalHttpError(413, `Invite at most ${MAX_BULK_INVITES} people at a time.`);
  const out = [];
  for (const inv of list) {
    const email = typeof inv?.email === "string" ? inv.email.trim().toLowerCase() : "";
    try {
      out.push({ email, ok: true, user: await engine.inviteUser({ email, name: inv.name, role: inv.role }) });
    } catch (e) {
      // Only the engine's own refusals are per row: privilege and anything unexpected fail the whole request.
      if (e?.name !== "PortalError" || e.status === 401 || e.status === 403) throw e;
      out.push({ email, ok: false, message: e.message, status: e.status ?? 400 });
    }
  }
  return out;
}

function found(value, message) {
  if (value == null) throw new PortalHttpError(404, message);
  return value;
}

// TODO(docs/sharing.md): until publishing moves a dataset's files behind signed cookies, a narrower sharing level would
// only be a label: the files would stay public. Refuse it rather than promise privacy the stack can't keep yet.
function setSharing(engine, id, body) {
  // Saved web maps are served by the API, which checks sharing on every read, so any level is real for them.
  if (body?.access !== "public" && !MAP_ID_RE.test(id)) {
    throw new PortalHttpError(409, "Restricting a dataset isn't available on this stack yet: its files would stay public. Share it with everyone for now.");
  }
  return engine.setSharing(id, { access: MAP_ID_RE.test(id) ? body?.access : "public", groups: Array.isArray(body?.groups) ? body.groups : [] });
}

/**
 * Who may change a dataset's details is the engine's rule; the catalog write happens in index.mjs (catalog-edit.mjs),
 * outside the portal state. Web maps change their details through /api/maps instead.
 */
function itemDetailsEdit(engine, id, body) {
  if (MAP_ID_RE.test(id)) throw new PortalHttpError(400, "Change a web map's details by saving the map.");
  if (!engine.canEditItemDetails(id)) throw new PortalHttpError(403, "Only the dataset's owner or an administrator can edit its details.");
  const details = itemDetailsFields(body && typeof body === "object" ? body : {});
  if (!Object.keys(details).length) throw new PortalHttpError(400, "Nothing to change.");
  return { [CATALOG_EDIT]: { id, details } };
}

/** Marks a portal answer that asks index.mjs to write the catalog. */
export const CATALOG_EDIT = Symbol("catalog edit");

/** Finds the route for a method and the path after /api/portal; null when there is none. */
export function matchPortalRoute(method, subPath) {
  for (const r of ROUTES) {
    if (r.method !== method) continue;
    const m = r.re.exec(subPath);
    if (m) {
      try {
        return { fn: r.fn, params: m.slice(1).map((p) => decodeURIComponent(p)) };
      } catch {
        throw new PortalHttpError(400, "The address is not valid");
      }
    }
  }
  return null;
}
