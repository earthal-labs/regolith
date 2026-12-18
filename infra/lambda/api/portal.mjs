// Members, groups, sharing and featured content: regolith-ui's portal API (docs/portal-api.md in the library) at
// /api/portal/*. The rules themselves are the library's (createPortalEngine, claimMembership), run here on the state
// kept by ./portal-store.mjs. This file only maps HTTP to engine calls and proves who is calling.
import { claimMembership, createPortalEngine, emptyPortalState, itemDetailsFields } from "@earthal-labs/regolith-ui/core";
import { MAP_ID_RE, narrowerLayers, widenLayers } from "./maps.mjs";
import { createPortalStore } from "./portal-store.mjs";
import { newEntries } from "./audit.mjs";
import { LINK_MAX_DAYS } from "./cookies.mjs";

export { emptyPortalState };

/** A portal call's failure, answered as { message } with its status. */
export class PortalHttpError extends Error {
  constructor(status, message, extra = undefined) {
    super(message);
    this.status = status;
    // More of the answer than its message (the layers a web map waits for).
    this.extra = extra;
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
export function createPortal({ call, table, adminEmail, audit = null }) {
  const onSaved = audit
    ? async (before, after) => {
        const entries = newEntries(before, after);
        if (entries.length) await audit.write(entries);
      }
    : undefined;
  const store = createPortalStore({ call, table, empty: () => emptyPortalState(), onSaved });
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
  ["DELETE", `/users/${seg}`, (e, [id]) => removeMember(e, id)],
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
  ["GET", "/items/owners", (e) => e.listItemOwners()],
  ["GET", `/items/${itemSeg}/sharing`, async (e, [id]) => withFiles(id, found(await e.getSharing(id), "That dataset doesn't exist or isn't shared with you."))],
  ["PUT", `/items/${itemSeg}/sharing`, async (e, [id], _q, b, ctx) => withFiles(id, await setSharing(e, id, b, ctx))],
  ["PATCH", `/items/${itemSeg}/details`, (e, [id], _q, b) => itemDetailsEdit(e, id, b)],
  // Who owns an item: anyone who may see it; handing it to another member: content:edit-any (the engine's rule).
  ["GET", `/items/${itemSeg}/owner`, async (e, [id]) => found(await e.getItemOwner(id), "That item doesn't exist or isn't shared with you.")],
  ["PUT", `/items/${itemSeg}/owner`, (e, [id], _q, b) => e.setItemOwner(id, typeof b?.userId === "string" ? b.userId : "")],
  ["PUT", `/items/${itemSeg}/thumbnail`, (e, [id], _q, b) => thumbnailSave(e, id, b)],
  ["GET", "/featured", (e) => e.getFeatured()],
  ["PUT", "/featured", (e, _p, _q, b) => e.setFeatured(b)],
  // Organization settings, custom roles and the activity log: the engine's own rules (portal:configure).
  ["GET", "/settings", (e) => e.getSettings()],
  ["PUT", "/settings", (e, _p, _q, b) => e.setSettings(b)],
  ["POST", "/roles", (e, _p, _q, b) => e.saveRole({ ...b, id: undefined })],
  ["PUT", `/roles/${seg}`, (e, [id], _q, b) => e.saveRole({ ...b, id })],
  ["DELETE", `/roles/${seg}`, (e, [id]) => e.deleteRole(id)],
  ["POST", `/items/${itemSeg}/links`, (e, [id], _q, b) => fileLinks(e, id, b)],
  ["GET", "/activity", async (e, _p, q) => activityFrom(e, sinceOf(q.get("since")))],
  // A dataset's files: the engine says who may, index.mjs does the work (a worker job, or the catalog editor).
  ["DELETE", `/items/${itemSeg}`, (e, [id]) => catalogJob(e, id, "delete")],
  ["POST", `/items/${itemSeg}/restore`, (e, [id], _q, b) => catalogJob(e, id, "restore", { version: versionOf(b?.version) })],
  ["POST", `/items/${itemSeg}/styles`, (e, [id], _q, b) => styleSave(e, id, b)],
  ["GET", "/health", (e) => adminOnly(e, { [CATALOG_HEALTH]: "read" })],
  ["POST", "/health", (e) => adminOnly(e, { [CATALOG_HEALTH]: "check" })],
  ["GET", "/usage", (e) => adminOnly(e, { [CATALOG_USAGE]: usageCounts(e) })],
  ["POST", "/basemaps", (e, _p, _q, b) => basemapUpload(e, b)],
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

// A dataset's sharing decides who finds it: the catalog each person is served leaves it out for the rest (listing.mjs).
// Its files stay public until restricted datasets move behind signed cookies (docs/sharing.md), and the share dialog
// says so. Saved web maps are served by the API, which checks sharing on every read, so any level is real for them.
//
// A web map is shared all or nothing: everyone who may open it must see all its layers. Sharing it wider than a layer is
// refused with the narrower layers listed (409), unless the request asks to share them too (shareLayers), which widens
// each of them first, in the same change: if any can't be changed, nothing is.
async function setSharing(engine, id, body, ctx) {
  const next = { access: body?.access, groups: Array.isArray(body?.groups) ? body.groups : [] };
  if (MAP_ID_RE.test(id) && ctx?.mapDoc) {
    const narrower = narrowerLayers(engine, ctx.mapDoc, next);
    if (narrower.length && body?.shareLayers !== true) {
      throw new PortalHttpError(409, "Some of this map's layers aren't shared as widely. Share them too, or keep the map as it is.", { layers: narrower });
    }
    if (narrower.length) await widenLayers(engine, narrower, next);
  }
  return engine.setSharing(id, next);
}

/** Tells the share dialog whether hiding the item leaves its files open (datasets) or not (web maps). */
function withFiles(id, sharing) {
  return sharing && typeof sharing === "object" ? { ...sharing, filesPublic: !MAP_ID_RE.test(id) } : sharing;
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

/** Marks an answer that asks index.mjs to delete a removed member's sign-in from the stack's Cognito pool. */
export const MEMBER_REMOVED = Symbol("member removed");

/**
 * Removes a member (the library's rules), and names their sign-in so index.mjs can delete it too: a removed person's
 * email and password shouldn't stay in the user pool. An invitation nobody took up yet has no sign-in id of its own,
 * so it is named by its email, which Cognito takes in place of the username.
 */
async function removeMember(engine, id) {
  const user = (await engine.listUsers()).find((u) => u.id === id);
  await engine.removeUser(id);
  const signIn = user?.status === "invited" ? user.email : user?.id;
  return signIn ? { [MEMBER_REMOVED]: signIn } : undefined;
}

/** Marks a portal answer that asks index.mjs to write the catalog. */
export const CATALOG_EDIT = Symbol("catalog edit");
/** Marks an answer that asks index.mjs to start a catalog job (delete, restore) on a dataset. */
export const CATALOG_JOB = Symbol("catalog job");
/** Marks an answer that asks index.mjs to save a style into a dataset's collection. */
export const STYLE_SAVE = Symbol("style save");
/** Marks an answer that asks index.mjs to save a new thumbnail picture for a dataset. */
export const THUMBNAIL_SAVE = Symbol("thumbnail save");
/** The largest thumbnail picture accepted, in bytes (the library's editor says the same). */
export const MAX_THUMBNAIL_BYTES = 1024 * 1024;
/** Picture types a thumbnail may be, each with the first bytes its file must start with. */
const THUMBNAIL_TYPES = {
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/gif": (b) => b.subarray(0, 4).toString("latin1") === "GIF8",
  "image/webp": (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
};

/** Datasets only: the owner or an administrator, a PNG, JPEG, GIF or WebP picture of at most 1 MB that is what it says. */
function thumbnailSave(engine, id, body) {
  if (MAP_ID_RE.test(id)) throw new PortalHttpError(400, "A web map's picture comes from its layers.");
  if (!engine.canEditItemDetails(id)) throw new PortalHttpError(403, "Only the dataset's owner or an administrator can change its picture.");
  const contentType = body?.contentType;
  const check = typeof contentType === "string" && Object.hasOwn(THUMBNAIL_TYPES, contentType) ? THUMBNAIL_TYPES[contentType] : null;
  if (!check) throw new PortalHttpError(400, "Use a PNG, JPEG, WebP or GIF image.");
  if (typeof body.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.data)) throw new PortalHttpError(400, "The picture isn't readable.");
  const bytes = Buffer.from(body.data, "base64");
  if (bytes.length > MAX_THUMBNAIL_BYTES) throw new PortalHttpError(413, "Use an image under 1 MB.");
  if (bytes.length < 12 || !check(bytes)) throw new PortalHttpError(400, "That file isn't the kind of image it says it is.");
  return { [THUMBNAIL_SAVE]: { id, contentType, bytes } };
}

/** Marks an answer that asks index.mjs for a presigned upload of a basemap file. */
export const BASEMAP_UPLOAD = Symbol("basemap upload");
/** The largest basemap file accepted: one presigned PUT carries at most 5 GB. A city or region extract fits. */
export const MAX_BASEMAP_BYTES = 5 * 1024 ** 3;

/** Administrators only: a .pmtiles file of at most 5 GB. Answers its name made safe for a key. */
async function basemapUpload(engine, body) {
  await adminOnly(engine, null);
  const name = typeof body?.name === "string" ? body.name : "";
  if (!/\.pmtiles$/i.test(name) || name.length > 200) throw new PortalHttpError(400, "Upload a .pmtiles file.");
  const size = body?.size;
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) throw new PortalHttpError(400, "The file is empty.");
  if (size > MAX_BASEMAP_BYTES) throw new PortalHttpError(413, "Use a basemap file under 5 GB, such as an extract of your area.");
  const stem =
    name
      .replace(/\.pmtiles$/i, "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "basemap";
  return { [BASEMAP_UPLOAD]: { stem } };
}

/** Marks an answer that asks index.mjs to read ("read") or start ("check") the catalog check. */
export const CATALOG_HEALTH = Symbol("catalog health");
/** Marks an answer carrying the portal's own counts, to which index.mjs adds the catalog's. */
export const CATALOG_USAGE = Symbol("catalog usage");

/** Marks an answer asking index.mjs for signed links to a protected dataset's files: { id, days }. */
export const FILE_LINKS = Symbol("file links");

/** Anyone who may see the dataset may link its files, for 1 to LINK_MAX_DAYS days. */
function fileLinks(engine, id, body) {
  if (!engine.canSeeItem(id)) throw new PortalHttpError(404, "That dataset doesn't exist or isn't shared with you.");
  const days = body?.days;
  if (!Number.isInteger(days) || days < 1 || days > LINK_MAX_DAYS) throw new PortalHttpError(400, `Links last 1 to ${LINK_MAX_DAYS} days.`);
  return { [FILE_LINKS]: { id, days } };
}

/** Marks an answer that index.mjs completes from the activity archive: { since, kept }. */
export const ACTIVITY_ARCHIVE = Symbol("activity archive");

/** What the portal keeps (the engine checks portal:configure); with a time, the archive adds what reaches further back. */
async function activityFrom(engine, options) {
  const kept = await engine.listActivity(options);
  return options.since ? { [ACTIVITY_ARCHIVE]: { since: options.since, kept } } : kept;
}

/** The activity log from a time (?since=, an ISO time), or all of it kept when none or an unreadable one is given. */
function sinceOf(value) {
  return typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value)) ? { since: value } : {};
}

const VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
function versionOf(value) {
  if (typeof value !== "string" || !VERSION_RE.test(value)) throw new PortalHttpError(400, "Say which version to restore, such as 1.0.2.");
  return value;
}

/** Datasets only: the owner (content:edit-own) or anyone with content:edit-any, as for details. */
function catalogJob(engine, id, kind, extra = {}) {
  if (MAP_ID_RE.test(id)) throw new PortalHttpError(400, kind === "delete" ? "Delete a web map from the map." : "Web maps keep no versions.");
  if (!engine.canEditItemDetails(id)) throw new PortalHttpError(403, "Only the dataset's owner or an administrator can do that.");
  return { [CATALOG_JOB]: { id, kind, ...extra } };
}

/** At most this many characters of style (the MapLibre style plus the symbology) in one save. */
export const MAX_STYLE_CHARS = 200_000;

function styleSave(engine, id, body) {
  if (MAP_ID_RE.test(id)) throw new PortalHttpError(400, "Save a web map's look by saving the map.");
  if (!engine.canEditItemDetails(id)) throw new PortalHttpError(403, "Only the dataset's owner or an administrator can save its styles.");
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (!title || title.length > 80) throw new PortalHttpError(400, "Give the style a name of up to 80 characters.");
  if (!body.symbology || typeof body.symbology !== "object") throw new PortalHttpError(400, "There is no style to save.");
  if (body.style !== undefined && (typeof body.style !== "object" || body.style === null || Array.isArray(body.style)))
    throw new PortalHttpError(400, "The map style must be a JSON object.");
  if (JSON.stringify(body).length > MAX_STYLE_CHARS) throw new PortalHttpError(413, "That style is too large to save.");
  return { [STYLE_SAVE]: { id, style: { title, symbology: body.symbology, default: body.default !== false, ...(body.style ? { style: body.style } : {}) } } };
}

async function adminOnly(engine, value) {
  const self = await engine.me();
  if (!self?.privileges?.includes("portal:configure")) throw new PortalHttpError(403, "Only administrators can see this.");
  return value;
}

/** Members, groups and saved maps, from the portal's own state. */
function usageCounts(engine) {
  const state = engine.toState();
  return {
    members: state.users.filter((u) => u.status !== "disabled").length,
    groups: state.groups.length,
    maps: Object.keys(state.items ?? {}).filter((id) => MAP_ID_RE.test(id)).length,
  };
}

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
